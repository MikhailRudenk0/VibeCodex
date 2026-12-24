import { query } from "@anthropic-ai/claude-agent-sdk";
import type { ModelInfo, EffortLevel } from "@anthropic-ai/claude-agent-sdk";
import { MessageQueue } from "./message-queue.js";
import type { Api, RawApi } from "grammy";
import { writeFile, readFile, mkdir } from "fs/promises";
import { join } from "path";
import { Streamer } from "./streamer.js";
import { findLatestSessionId, listProjects, type ProjectInfo } from "./projects.js";
import { stateDir, stateFile } from "./state.js";

export type { ModelInfo, EffortLevel };

export class Bridge {
  projectPath: string;
  sessionId: string | undefined;
  model: string | undefined;
  effort: EffortLevel | undefined;
  private cachedModels: ModelInfo[] = [];
  private isProcessing = false;
  get busy(): boolean { return this.isProcessing; }
  private api: Api<RawApi>;
  private currentQuery: ReturnType<typeof query> | null = null;
  private currentStreamer: Streamer | null = null;
  private readonly pending = new MessageQueue();

  constructor(api: Api<RawApi>, projectPath?: string) {
    this.api = api;
    this.projectPath = projectPath || process.cwd();
  }

  /** Claude Code keeps one folder per project under ~/.claude/projects. */
  async listProjects(): Promise<ProjectInfo[]> {
    return listProjects();
  }

  async resumeLatestSession(): Promise<string | undefined> {
    this.sessionId = await findLatestSessionId(this.projectPath);
    return this.sessionId;
  }

  clearSession(): void {
    this.sessionId = undefined;
    this.saveState();
  }

  static async loadState(): Promise<{
    sessionId: string;
    projectPath: string;
    model?: string;
    effort?: EffortLevel;
  } | null> {
    try {
      const data = JSON.parse(await readFile(stateFile("state"), "utf-8"));
      if (data.sessionId && data.projectPath) return data;
    } catch {}
    return null;
  }

  saveState(): void {
    const data = JSON.stringify({
      sessionId: this.sessionId,
      projectPath: this.projectPath,
      model: this.model,
      effort: this.effort,
    });
    mkdir(stateDir(), { recursive: true })
      .then(() => writeFile(stateFile("state"), data))
      .catch(() => {});
  }

  /** Claude's effort levels are fixed, unlike Codex's per-model list. */
  async getSupportedEfforts(): Promise<string[]> {
    return ["low", "medium", "high", "xhigh", "max"];
  }

  async getSupportedModels(): Promise<ModelInfo[]> {
    if (this.cachedModels.length > 0) return this.cachedModels;
    if (!this.currentQuery) return [];
    try {
      this.cachedModels = await this.currentQuery.supportedModels();
      return this.cachedModels;
    } catch {
      return [];
    }
  }

  async setModel(model: string): Promise<boolean> {
    this.model = model;
    this.saveState();
    if (this.currentQuery) {
      try {
        await this.currentQuery.setModel(model);
        return true;
      } catch {
        return false;
      }
    }
    return true;
  }

  async setEffort(effort: EffortLevel): Promise<boolean> {
    this.effort = effort;
    this.saveState();
    if (this.currentQuery) {
      try {
        await this.currentQuery.applyFlagSettings({ effortLevel: effort });
        return true;
      } catch {
        return false;
      }
    }
    return true;
  }

  private buildStatusLine(result: {
    total_cost_usd?: number;
    modelUsage?: Record<string, { inputTokens: number; outputTokens: number; costUSD: number }>;
  }): string {
    const parts: string[] = [];

    // Model name: use the selected model or extract from modelUsage keys
    const modelName = this.model
      || (result.modelUsage ? Object.keys(result.modelUsage)[0] : undefined);
    if (modelName) {
      const short = modelName
        .replace(/^claude-/, "")
        .replace(/-\d{8}$/, "");
      parts.push(short);
    }

    // Effort
    if (this.effort) {
      parts.push(this.effort);
    }

    // Tokens from modelUsage
    if (result.modelUsage) {
      let totalIn = 0;
      let totalOut = 0;
      for (const u of Object.values(result.modelUsage)) {
        totalIn += u.inputTokens;
        totalOut += u.outputTokens;
      }
      const fmt = (n: number) => n >= 1_000_000
        ? (n / 1_000_000).toFixed(1) + "M"
        : n >= 1_000
          ? (n / 1_000).toFixed(0) + "k"
          : String(n);
      parts.push(`${fmt(totalIn)}↓ ${fmt(totalOut)}↑`);
    }

    // Cost
    if (result.total_cost_usd != null && result.total_cost_usd > 0) {
      parts.push(`$${result.total_cost_usd.toFixed(2)}`);
    }

    return parts.length > 0 ? `\`${parts.join(" · ")}\`` : "";
  }

  async stop(): Promise<boolean> {
    const query = this.currentQuery, streamer = this.currentStreamer;
    if (!query || !this.isProcessing) return false;
    try {
      await query.interrupt();
    } catch {
      // interrupt may throw if already finished
    }
    // The interrupted query may already have handed off to the next message.
    if (streamer && this.currentQuery === query) {
      await streamer.append("\n\n⛔ Остановлено");
      await streamer.finalize();
    }
    return true;
  }

  async sendMessage(
    chatId: number,
    text: string,
    images?: { data: string; mediaType: string }[],
    messageThreadId?: number
  ): Promise<void> {
    if (this.isProcessing) {
      return this.pending.enqueue(this.api, { chatId, text, images, messageThreadId });
    }

    this.isProcessing = true;

    // Instant acknowledgment so the user sees the request was accepted right
    // away, even before Claude produces its first token. The streamer then
    // edits THIS message in place as the answer streams in (no extra clutter).
    let ackMessageId: number | undefined;
    try {
      const ack = await this.api.sendMessage(chatId, "⏳ Взял в работу…", { message_thread_id: messageThreadId });
      ackMessageId = ack.message_id;
    } catch {
      // If the ack fails, the streamer just sends its own first message.
    }

    const streamer = new Streamer(this.api, chatId, ackMessageId);
    this.currentStreamer = streamer;
    let statusLine: string | undefined;

    try {
      let promptInput: any;

      if (images && images.length > 0) {
        // Use content blocks for images
        const content: any[] = [];
        if (text) {
          content.push({ type: "text", text });
        }
        for (const img of images) {
          content.push({
            type: "image",
            source: {
              type: "base64",
              media_type: img.mediaType,
              data: img.data,
            },
          });
        }

        // For images, we need streaming input mode
        async function* generateMessages() {
          yield {
            type: "user" as const,
            message: {
              role: "user" as const,
              content,
            },
          };
        }
        promptInput = generateMessages();
      } else {
        promptInput = text;
      }

      this.currentQuery = query({
        prompt: promptInput,
        options: {
          cwd: this.projectPath,
          ...(this.sessionId ? { resume: this.sessionId } : {}),
          ...(this.model ? { model: this.model } : {}),
          ...(this.effort ? { effort: this.effort } : {}),
          allowedTools: [
            "Read",
            "Edit",
            "Write",
            "Bash",
            "Glob",
            "Grep",
            "WebSearch",
            "WebFetch",
            "Task",
          ],
          permissionMode: "bypassPermissions",
          allowDangerouslySkipPermissions: true,
          systemPrompt: { type: "preset", preset: "claude_code" },
          settingSources: ["project"],
        },
      });

      if (this.cachedModels.length === 0) {
        this.currentQuery.supportedModels().then((models) => {
          this.cachedModels = models;
        }).catch(() => {});
      }

      for await (const message of this.currentQuery) {
        // Capture session ID from any message
        if ("session_id" in message && message.session_id) {
          this.sessionId = message.session_id;
          this.saveState();
        }

        if (message.type === "assistant" && message.message) {
          // Extract text from content blocks
          const content = message.message.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (block.type === "text" && block.text) {
                await streamer.append(block.text);
              }
            }
          }
        }

        if (message.type === "result") {
          if (message.is_error && "errors" in message) {
            const errors = (message as any).errors as string[];
            if (errors?.length) {
              await streamer.append(`\n\nError: ${errors.join("\n")}`);
            }
          }
          statusLine = this.buildStatusLine(message as any);
        }
      }
    } catch (err: any) {
      await streamer.append(`\n\nBridge error: ${err.message || err}`);
    } finally {
      await streamer.finalize(statusLine);
      this.currentQuery = null;
      this.currentStreamer = null;
      this.isProcessing = false;

      // Process queued message if any
      const next = this.pending.shift();
      if (next) {
        this.sendMessage(next.chatId, next.text, next.images, next.messageThreadId).catch((err) => {
          console.error("Queued sendMessage error:", err);
        });
      }
    }
  }
}
