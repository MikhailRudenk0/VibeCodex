import { recoverDeliveries } from "./delivery.js";
import { audit } from "./audit.js";
import { Bot, InlineKeyboard, type Context } from "grammy";
import { existsSync } from "fs";
import { dirname, join } from "node:path";
import { writeFile, unlink } from "fs/promises";
import { randomUUID } from "node:crypto";
import type { Config } from "./config.js";
import { Bridge } from "./bridge.js";
import { CodexBridge } from "./codex/bridge.js";
import { formatRelativeTime, type ProjectInfo } from "./projects.js";
import { setInstanceId } from "./state.js";
import { ProjectScope } from "./project-scope.js";
import { sendProjectFile } from "./send-file.js";
import { transcribeAudio } from "./transcription.js";
import { ForumQueue, type WaitReason } from "./forum-queue.js";
import { installForumTelegramLimiter } from "./forum-telegram.js";

/**
 * What the Telegram layer needs from an agent backend. Both bridges satisfy it,
 * so every handler below is provider-agnostic.
 */
interface AgentBridge {
  projectPath: string;
  readonly busy?: boolean;
  sessionId: string | undefined;
  model: string | undefined;
  effort: string | undefined;
  listProjects(): Promise<ProjectInfo[]>;
  resumeLatestSession(): Promise<string | undefined>;
  clearSession(): void;
  saveState(): void;
  getSupportedModels(): Promise<{ value: string; displayName: string }[]>;
  /** Effort levels this backend accepts right now, in the order to show them. */
  getSupportedEfforts(): Promise<string[]>;
  setModel(model: string): Promise<boolean>;
  setEffort(effort: string): Promise<boolean>;
  stop(): Promise<boolean>;
  sendMessage(
    chatId: number,
    text: string,
    images?: { data: string; mediaType: string }[],
    messageThreadId?: number,
    onAgentFinished?: () => void,
  ): Promise<void>;
}

interface EffortChoice { value: string; label: string; desc: string }

/**
 * Presentation for effort levels. Which ones are offered is decided by the
 * backend — Codex reports them per model and they differ between models — so
 * anything unknown still renders with its bare name rather than disappearing.
 */
const EFFORT_LABELS: Record<string, { label: string; desc: string }> = {
  minimal: { label: "⚪ Minimal", desc: "Almost no reasoning" },
  low:     { label: "🟢 Low",     desc: "Fast, lighter reasoning" },
  medium:  { label: "🟡 Medium",  desc: "Balanced" },
  high:    { label: "🟠 High",    desc: "Deep reasoning" },
  xhigh:   { label: "🔴 XHigh",   desc: "Extended, for hard tasks" },
  max:     { label: "⚫ Max",     desc: "Maximum effort" },
  ultra:   { label: "🟣 Ultra",   desc: "Beyond max, slowest" },
};

function workspaceOf(project: string): string {
  let directory = project;
  while (directory !== dirname(directory)) {
    if (existsSync(join(directory, ".git"))) return directory;
    directory = dirname(directory);
  }
  return project;
}

function telegramSignal(signal?: AbortSignal): Parameters<Context["api"]["getFile"]>[1] {
  return signal as unknown as Parameters<Context["api"]["getFile"]>[1];
}

function describeEffort(value: string): EffortChoice {
  const known = EFFORT_LABELS[value];
  return { value, label: known?.label ?? value, desc: known?.desc ?? "" };
}

const FORUM_WAIT: Record<WaitReason, string> = {
  topic: "жду завершения предыдущего запроса в этой теме",
  checkout: "жду, пока освободится общий рабочий каталог",
  capacity: "жду свободного слота Codex",
};

export async function createBot(config: Config, bot = new Bot(config.telegramBotToken)): Promise<Bot> {
  // До всего остального: состояние этого инстанса не должно смешаться с чужим.
  setInstanceId(config.instance);

  const scope = config.allowedProjectRoot ? new ProjectScope(config.allowedProjectRoot) : undefined;
  const forum = config.forum;
  if (forum) installForumTelegramLimiter(bot.api, forum.chatId);

  // Токен и рабочий каталог берутся из одного блока настроек, но сам токен мог
  // быть вписан не тот. Спрашиваем у Telegram, кто мы, и сверяем с ожиданием —
  // лучше не стартовать вовсе, чем отвечать из чужого бота.
  const me = await bot.api.getMe();
  if (config.expectedUsername && me.username?.toLowerCase() !== config.expectedUsername.toLowerCase()) {
    throw new Error(
      `Инстанс "${config.instance}" ожидал бота @${config.expectedUsername}, ` +
      `а токен принадлежит @${me.username}. Проверьте bot.token в настройках.`
    );
  }
  await recoverDeliveries(bot.api);
  console.log(`Instance "${config.instance}" → @${me.username}, project ${config.projectPath}`);

  const legacyScope = forum ? "forum-other" : undefined;
  const baseBridge: AgentBridge =
    config.provider === "codex"
      ? new CodexBridge(bot.api, config.projectPath, { ...config.codex, allowedProjectRoot: config.allowedProjectRoot, stateScope: legacyScope })
      : new Bridge(bot.api, config.projectPath);
  const queue = forum && new ForumQueue(forum.maxConcurrent);
  const topicBridges = new Map<number, AgentBridge>();
  const topicContext = new WeakMap<Context, number>();
  const bridgeFor = (ctx: Context) => topicBridges.get(topicContext.get(ctx) ?? 0) ?? baseBridge;
  const routeKey = (ctx: Context) => String(topicContext.get(ctx) ?? "other");
  const busy = (ctx: Context) => bridgeFor(ctx).busy || queue?.busy(routeKey(ctx));
  const threadFor = (ctx: Context) => {
    const topic = topicContext.get(ctx);
    return topic === 1 ? undefined : topic ?? ctx.msg?.message_thread_id;
  };
  const submit = async (ctx: Context, task: (agentFinished?: () => void, signal?: AbortSignal) => Promise<void>) => {
    if (!queue) return task();
    const project = bridgeFor(ctx).projectPath;
    const route = routeKey(ctx);
    const result = queue.submit(route, workspaceOf(project), async (release, signal) => {
      if (signal.aborted) return;
      try {
        await task(topicContext.has(ctx) ? release : undefined, signal);
      } catch (err) {
        if (signal.aborted) return;
        console.error("Forum request interrupted:", err instanceof Error ? err.name : "UnknownError");
        release();
        await ctx.reply("Обработка запроса прервалась. Проверь результат перед повтором.");
      }
    });
    if (result.status === "started") return;
    const notice = result.status === "queued"
      ? `⏳ Запрос принят в очередь. Пока ${FORUM_WAIT[result.reason]}.`
      : "Очередь заполнена. Пришли запрос позже.";
    try {
      const msg = ctx.msg;
      await ctx.reply(notice, msg ? {
        reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true },
      } : undefined);
      audit("forum.queue_receipt", { route, status: result.status,
        ...(result.status === "queued" ? { reason: result.reason } : {}) });
    } catch (err) {
      audit("forum.queue_receipt_failed", { route, status: result.status,
        errorType: err instanceof Error ? err.name : "UnknownError" });
    }
  };
  const prompt = (
    ctx: Context, text: string, images?: { data: string; mediaType: string }[],
    agentFinished?: () => void, signal?: AbortSignal,
  ) => {
    if (signal?.aborted) return;
    const sent = bridgeFor(ctx).sendMessage(ctx.chat!.id, text, images, threadFor(ctx), agentFinished);
    if (queue) return sent;
    void sent.catch(err => console.error("sendMessage error:", err));
  };

  /**
   * Backing lists for /switch keyboards, keyed by the message the buttons live
   * on. A single shared list would let one user's tap land on another user's
   * project, or an old message's button point at the wrong index.
   */
  const switchChoices = new Map<string, ProjectInfo[]>();

  // Restore saved state (survives OOM restarts), fall back to session discovery
  const saved =
    config.provider === "codex" ? await CodexBridge.loadState(legacyScope) : await Bridge.loadState();
  // Model and effort are preferences: they survive even when the saved project
  // is gone or the session was cleared with /new.
  if (saved?.model) baseBridge.model = saved.model;
  if (saved?.effort) baseBridge.effort = saved.effort;

  const projectUsable = saved ? (scope?.allowsDirectory(saved.projectPath) ?? existsSync(saved.projectPath)) : false;
  if (saved && !projectUsable) {
    console.log(`Saved project ${saved.projectPath} no longer exists; keeping ${baseBridge.projectPath}`);
  } else if (saved) {
    baseBridge.projectPath = scope?.directory(saved.projectPath) ?? saved.projectPath;
    baseBridge.sessionId = saved.sessionId;
  }

  if (saved?.sessionId && projectUsable) {
    console.log(
      `Restored state: project=${saved.projectPath}, session=${saved.sessionId.slice(0, 8)}..., ` +
      `model=${saved.model || "default"}, effort=${saved.effort || "default"}`
    );
  } else if (!forum) {
    const resumedId = await baseBridge.resumeLatestSession();
    console.log(
      resumedId
        ? `Resuming session: ${resumedId.slice(0, 8)}... in ${baseBridge.projectPath}`
        : `Starting fresh in ${baseBridge.projectPath}`
    );
  }

  if (forum) {
    for (const [topicId, topic] of forum.topics) {
      const stateScope = `forum-${forum.chatId}-${topicId}`;
      const bridge = new CodexBridge(bot.api, topic.projectPath, {
        ...config.codex, allowedProjectRoot: config.allowedProjectRoot, stateScope,
      });
      const stored = await CodexBridge.loadState(stateScope);
      const inherited = !stored && topic.resumeLegacy ? await CodexBridge.loadState() : null;
      const restored = stored ?? inherited;
      if (restored) {
        bridge.model = restored.model;
        bridge.effort = restored.effort;
        if (scope?.allowsDirectory(restored.projectPath)) {
          bridge.projectPath = scope.directory(restored.projectPath);
          bridge.sessionId = restored.sessionId;
        }
      }
      if (inherited) await bridge.saveState();
      topicBridges.set(topicId, bridge);
    }
  }

  // Global error handler — prevents crashes from unhandled errors
  bot.catch((err) => {
    const ctx = err.ctx;
    const e = err.error;
    const updateId = ctx.update.update_id;
    console.error(`Error handling update ${updateId}:`, e);
  });

  // Auth middleware — silently drop unauthorized users
  bot.use(async (ctx, next) => {
    if (!ctx.from?.id || !config.allowedUserIds.includes(ctx.from.id)) return;
    if (forum && ctx.chat?.id === forum.chatId) {
      const msg = ctx.msg;
      if (!msg || msg.date === 0) return;
      const id = msg.is_topic_message ? msg.message_thread_id : 1;
      if (id === undefined || !topicBridges.has(id)) return;
      topicContext.set(ctx, id);
    }
    if (!forum) return next();
    void next().catch(err => {
      console.error("Forum update failed:", err instanceof Error ? err.name : "UnknownError");
    });
  });

  // /start command
  bot.command("start", async (ctx) => {
    const bridge = bridgeFor(ctx);
    await ctx.reply(
      `VibeCodex «${config.instance}» (${config.provider}).\nProject: \`${bridge.projectPath}\`\n\nCommands:\n/projects — list projects\n/switch — change project\n/new — fresh session\n/stop — interrupt current task\n/status — current state\n/file <path> — send a file`,
      { parse_mode: "Markdown" }
    );
  });

  // /status command
  bot.command("status", async (ctx) => {
    const bridge = bridgeFor(ctx);
    const sessionInfo = bridge.sessionId
      ? `\`${bridge.sessionId.slice(0, 8)}...\``
      : "none (will start on next message)";
    const modelInfo = bridge.model || "default";
    const effortInfo = bridge.effort || "default";
    const queued = queue ? queue.status(routeKey(ctx)) : undefined;
    const task = queued?.phase === "running" ? "задача выполняется"
      : queued?.phase === "delivering" ? "доставляю ответ"
      : bridge.busy ? "задача выполняется"
      : queued?.waiting ? "задача ожидает запуска" : "свободно";
    const queueInfo = queued
      ? `\nСостояние — ${task}` + (queued.reason
        ? `\nВ очереди — ${queued.waiting}. Пока ${FORUM_WAIT[queued.reason]}.` : "")
      : "";
    await ctx.reply(
      `Provider: \`${config.provider}\`\nProject: \`${bridge.projectPath}\`\nSession: ${sessionInfo}\nModel: \`${modelInfo}\`\nEffort: \`${effortInfo}\`` +
        queueInfo,
      { parse_mode: "Markdown" }
    );
  });

  // /help command
  bot.command("help", async (ctx) => {
    await ctx.reply(
      `*Команды:*\n` +
      `/help — это сообщение\n` +
      `/stop — остановить текущую задачу\n` +
      `/new — новая сессия (сброс контекста)\n` +
      `/status — текущий проект и сессия\n` +
      `/model — выбрать модель\n` +
      `/effort — уровень усилий\n` +
      `/projects — список проектов\n` +
      `/switch — переключить проект\n` +
      `/file <путь> — скачать файл с сервера\n\n` +
      `Поддерживает: текст, голос, фото. Файлы можно попросить обычным сообщением — бот прикрепит их к чату.`,
      { parse_mode: "Markdown" }
    );
  });

  // /model command — show model picker
  bot.command("model", async (ctx) => {
    const bridge = bridgeFor(ctx);
    const models = await bridge.getSupportedModels();
    if (models.length === 0) {
      await ctx.reply(
        "Модели недоступны. Отправь любое сообщение чтобы начать сессию, затем попробуй снова."
      );
      return;
    }

    const keyboard = new InlineKeyboard();
    for (const m of models) {
      const current = bridge.model === m.value ? " ✓" : "";
      keyboard.text(`${m.displayName}${current}`, `model:${m.value}`).row();
    }

    await ctx.reply("Выбери модель:", { reply_markup: keyboard });
  });

  // Handle model selection callback
  bot.callbackQuery(/^model:/, async (ctx) => {
    const bridge = bridgeFor(ctx);
    if (forum && busy(ctx)) { await ctx.answerCallbackQuery({ text: "Сначала заверши задачу." }); return; }
    const modelValue = ctx.callbackQuery.data.slice("model:".length);
    const ok = await bridge.setModel(modelValue);
    await ctx.answerCallbackQuery();
    if (ok) {
      await ctx.editMessageText(`Модель: \`${modelValue}\``, { parse_mode: "Markdown" });
    } else {
      await ctx.editMessageText(`Не удалось переключить модель на \`${modelValue}\``, { parse_mode: "Markdown" });
    }
  });

  // /effort command — show effort level picker
  bot.command("effort", async (ctx) => {
    const bridge = bridgeFor(ctx);
    const efforts = await bridge.getSupportedEfforts();
    if (efforts.length === 0) {
      await ctx.reply("Уровни усилий недоступны. Отправь любое сообщение, затем попробуй снова.");
      return;
    }

    const keyboard = new InlineKeyboard();
    for (const value of efforts) {
      const current = bridge.effort === value ? " ✓" : "";
      keyboard.text(`${describeEffort(value).label}${current}`, `effort:${value}`).row();
    }

    await ctx.reply("Уровень усилий:", { reply_markup: keyboard });
  });

  // Handle effort selection callback
  bot.callbackQuery(/^effort:/, async (ctx) => {
    const bridge = bridgeFor(ctx);
    if (forum && busy(ctx)) { await ctx.answerCallbackQuery({ text: "Сначала заверши задачу." }); return; }
    const effortValue = ctx.callbackQuery.data.slice("effort:".length);
    const ok = await bridge.setEffort(effortValue);
    await ctx.answerCallbackQuery();
    const info = describeEffort(effortValue);
    if (ok) {
      const suffix = info.desc ? ` — ${info.desc}` : "";
      await ctx.editMessageText(`Effort: ${info.label}${suffix}`, { parse_mode: "Markdown" });
    } else {
      await ctx.editMessageText(`Не удалось установить effort: \`${effortValue}\``, { parse_mode: "Markdown" });
    }
  });

  // /stop command — interrupt the running Claude query
  bot.command("stop", async (ctx) => {
    const bridge = bridgeFor(ctx);
    if (queue && !bridge.busy && queue.cancel(routeKey(ctx))) {
      await ctx.reply("Ожидающие запросы этой темы отменены.");
      return;
    }
    if (!await bridge.stop()) {
      await ctx.reply("Нечего останавливать.");
    }
  });

  // /new command — fresh session, same project
  bot.command("new", async (ctx) => {
    if (busy(ctx)) { await ctx.reply("Сначала заверши задачу или используй /stop."); return; }
    bridgeFor(ctx).clearSession();
    await ctx.reply("Session cleared. Next message starts a fresh conversation.");
  });

  // /file command — send a file from the server to Telegram
  bot.command("file", ctx => submit(ctx, async (_finished, signal) => {
    const bridge = bridgeFor(ctx);
    const args = ctx.match;
    if (!args) {
      await ctx.reply("Usage: `/file <path>`\nExample: `/file presentation.pdf`", { parse_mode: "Markdown" });
      return;
    }

    try {
      await sendProjectFile(bot.api, scope ?? new ProjectScope(bridge.projectPath), ctx.chat.id,
        bridge.projectPath, { path: args }, signal, threadFor(ctx));
    } catch (err: any) {
      if (signal?.aborted) return;
      await ctx.reply(`Не удалось отправить файл: ${err.message}`);
    }
  }));

  // /projects command — list available projects
  bot.command("projects", async (ctx) => {
    const projects = await bridgeFor(ctx).listProjects();
    if (projects.length === 0) {
      await ctx.reply("Проектов пока нет — они появятся после первой задачи в каталоге.");
      return;
    }

    const lines = projects.slice(0, 20).map(
      (p, i) => `${i + 1}. **${p.name}** (${formatRelativeTime(p.lastActivity)})\n   \`${p.path}\``
    );
    await ctx.reply(lines.join("\n"), { parse_mode: "Markdown" });
  });

  // /switch command — show project picker
  bot.command("switch", async (ctx) => {
    const projects = await bridgeFor(ctx).listProjects();
    if (projects.length === 0) {
      await ctx.reply("Проектов пока нет — они появятся после первой задачи в каталоге.");
      return;
    }

    // Telegram rejects callback_data over 64 bytes and project paths routinely
    // exceed that, so the buttons carry an index into the list they were built from.
    const choices = projects.slice(0, 20);
    const keyboard = new InlineKeyboard();
    choices.forEach((project, index) => {
      keyboard
        .text(`${project.name} (${formatRelativeTime(project.lastActivity)})`, `switch:${index}`)
        .row();
    });

    const sent = await ctx.reply("Pick a project:", { reply_markup: keyboard });
    switchChoices.set(`${ctx.chat.id}:${sent.message_id}`, choices);
    // Keep the map from growing without bound across a long-running process.
    if (switchChoices.size > 50) {
      switchChoices.delete(switchChoices.keys().next().value!);
    }
  });

  // Handle inline keyboard callbacks for project switching
  bot.callbackQuery(/^switch:/, async (ctx) => {
    const bridge = bridgeFor(ctx);
    const messageId = ctx.callbackQuery.message?.message_id;
    const choices = messageId === undefined ? undefined : switchChoices.get(`${ctx.chat?.id}:${messageId}`);
    const choice = choices?.[Number(ctx.callbackQuery.data.slice("switch:".length))];
    if (!choice) {
      await ctx.answerCallbackQuery();
      await ctx.editMessageText("Этот список устарел — вызови /switch заново.");
      return;
    }
    if (busy(ctx)) { await ctx.answerCallbackQuery({ text: "Сначала заверши задачу или используй /stop." }); return; }
    if (scope && !scope.allowsDirectory(choice.path)) { await ctx.answerCallbackQuery({ text: "Проект недоступен." }); return; }
    const projectPath = scope ? scope.directory(choice.path) : choice.path;
    let resumedId: string | undefined;
    if (!forum) {
      bridge.projectPath = projectPath;
      resumedId = await bridge.resumeLatestSession();
      bridge.saveState();
    } else if (bridge.projectPath !== projectPath) {
      bridge.projectPath = projectPath;
      bridge.clearSession();
    } else {
      resumedId = bridge.sessionId;
    }
    const name = projectPath.split("/").filter(Boolean).pop() || projectPath;
    await ctx.answerCallbackQuery();
    const sessionNote = resumedId
      ? `Resumed session \`${resumedId.slice(0, 8)}...\``
      : "Starting fresh session.";
    await ctx.editMessageText(`Switched to **${name}**\n\`${projectPath}\`\n\n${sessionNote}`, {
      parse_mode: "Markdown",
    });
  });

  // Handle photo messages (images)
  bot.on("message:photo", ctx => submit(ctx, async (finished, signal) => {
    const photo = ctx.message.photo;
    if (!photo || photo.length === 0) return;

    // Get highest resolution photo
    const largest = photo[photo.length - 1];
    const file = await ctx.api.getFile(largest.file_id, telegramSignal(signal));

    if (!file.file_path) {
      await ctx.reply("Could not download image.");
      return;
    }

    // Download the file
    const url = `https://api.telegram.org/file/bot${config.telegramBotToken}/${file.file_path}`;
    const timeout = AbortSignal.timeout(30_000);
    const response = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!response.ok) {
      await ctx.reply("Could not download image.");
      return;
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    const base64 = buffer.toString("base64");

    const ext = file.file_path.split(".").pop()?.toLowerCase() || "jpg";
    const mediaTypeMap: Record<string, string> = {
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      png: "image/png",
      gif: "image/gif",
      webp: "image/webp",
    };
    const mediaType = mediaTypeMap[ext] || "image/jpeg";

    const caption = ctx.message.caption || "What do you see in this image?";
    await prompt(ctx, caption, [
      { data: base64, mediaType },
    ], finished, signal);
  }));

  // Decode voice locally, then forward the recognized text to the selected agent.
  bot.on("message:voice", ctx => submit(ctx, async (finished, signal) => {
    const voice = ctx.message.voice;

    // getFile can fail with 504 Gateway Timeout for large/slow files — retry once
    let file;
    try {
      file = await ctx.api.getFile(voice.file_id, telegramSignal(signal));
    } catch (err: any) {
      if (signal?.aborted) return;
      console.error(`getFile failed (attempt 1): ${err.message}`);
      // Retry once after a short delay
      try {
        await new Promise((r) => setTimeout(r, 3000));
        if (signal?.aborted) return;
        file = await ctx.api.getFile(voice.file_id, telegramSignal(signal));
      } catch (retryErr: any) {
        if (signal?.aborted) return;
        console.error(`getFile failed (attempt 2): ${retryErr.message}`);
        await ctx.reply("Не удалось скачать голосовое сообщение. Попробуй ещё раз.");
        return;
      }
    }

    if (!file.file_path) {
      await ctx.reply("Could not download voice message.");
      return;
    }

    // Download the .oga file to a temp location
    const url = `https://api.telegram.org/file/bot${config.telegramBotToken}/${file.file_path}`;
    const tmpPath = `/tmp/vibeide-voice-${randomUUID()}.oga`;

    let text: string;
    try {
      const timeout = AbortSignal.timeout(30_000);
      const response = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      if (!response.ok) throw new Error(`скачивание аудио: HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      await writeFile(tmpPath, buffer);

      // Local transcription; PyAV decodes OGG/Opus directly
      text = await transcribeAudio(tmpPath, { durationSeconds: voice.duration, signal });
      console.log(`Voice transcribed (${voice.duration}s, ${text.length} characters)`);

    } catch (err: any) {
      if (signal?.aborted) return;
      console.error("Voice transcription error:", err);
      await ctx.reply(`Не удалось распознать голос: ${err.message}`);
      return;
    } finally {
      await unlink(tmpPath).catch(() => {});
    }
    if (signal?.aborted) return;
    const preview = async () => {
      for (let offset = 0; offset < text.length; offset += 3800) {
        if (signal?.aborted) return;
        await ctx.reply(`🎤 ${text.slice(offset, offset + 3800)}`, undefined, telegramSignal(signal));
      }
    };
    if (!finished) {
      await preview();
      await prompt(ctx, text, undefined, finished, signal);
    } else {
      const showing = preview().catch(err => {
        if (!signal?.aborted) console.error("Voice preview delivery failed:", err instanceof Error ? err.name : "UnknownError");
      });
      try { await prompt(ctx, text, undefined, finished, signal); }
      finally { await showing; }
    }
  }));

  // Handle text messages — forward to Claude
  // NOTE: sendMessage is NOT awaited so the handler returns immediately,
  // allowing Grammy to process the next update (e.g. /stop) without waiting.
  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text;
    if (!text || text.startsWith("/")) return; // Skip unhandled commands
    await submit(ctx, async (finished, signal) => { await prompt(ctx, text, undefined, finished, signal); });
  });

  return bot;
}
