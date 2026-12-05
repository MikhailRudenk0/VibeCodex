import { audit } from "../audit.js";
import type { Api, RawApi } from "grammy";
import { writeFile, readFile, mkdir, rename, unlink } from "fs/promises";
import { existsSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import { Streamer } from "../streamer.js";
import type { ProjectInfo } from "../projects.js";
import { AppServer, type AppServerNotification } from "./app-server.js";
import { stateFile } from "../state.js";
import { ProjectScope } from "../project-scope.js";
import { SEND_FILE_TOOL, FILE_DELIVERY_INSTRUCTIONS, sendProjectFile, toolResult, type ToolResult } from "../send-file.js";
import { FileGateway } from "../file-gateway.js";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";


/**
 * Effort levels differ per model (gpt-6-luna has no `ultra`, and no model has
 * `minimal`), so the real list comes from model/list rather than a constant here.
 */
export type CodexEffort = string;

export interface ModelChoice {
  value: string;
  displayName: string;
}

export interface CodexBridgeOptions {
  sandboxMode?: "read-only" | "workspace-write" | "danger-full-access";
  approvalPolicy?: "never" | "on-request" | "on-failure" | "untrusted";
  /** When true, a one-line notice per shell command is folded into the streamed reply. */
  toolNotices?: boolean;
  allowedProjectRoot?: string;
  fileDeliveryMcp?: boolean;
  stateScope?: string;
}

interface QueuedMessage {
  chatId: number;
  text: string;
  images?: { data: string; mediaType: string }[];
  messageThreadId?: number;
}

interface SavedState {
  /** Absent after /new — the project and preferences still have to survive. */
  sessionId?: string;
  projectPath: string;
  model?: string;
  effort?: CodexEffort;
}

function codexStatePath(stateScope?: string): string {
  const legacy = stateFile("state-codex");
  if (stateScope === undefined) return legacy;
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(stateScope)) throw new Error("Invalid Codex state scope");
  return join(legacy + ".d", stateScope + ".json");
}

// turn/start takes a structured policy; thread/start takes the plain mode string.
const SANDBOX_POLICY = {
  "read-only": { type: "readOnly" as const },
  "workspace-write": { type: "workspaceWrite" as const },
  "danger-full-access": { type: "dangerFullAccess" as const },
};

export class CodexBridge {
  projectPath: string;
  /** Codex calls it a thread; the rest of the bot calls it a session. Same thing. */
  sessionId: string | undefined;
  model: string | undefined;
  effort: CodexEffort | undefined;

  private readonly api: Api<RawApi>;
  private readonly server: AppServer;
  private readonly options: Required<Omit<CodexBridgeOptions, "allowedProjectRoot" | "stateScope">>;
  private readonly scoped: boolean;
  private readonly statePath: string;
  private stateWrite: Promise<void> = Promise.resolve();
  private metadataRequests = 0;
  private readonly scope?: ProjectScope;
  private activeDelivery: {
    chatId: number;
    cwd: string;
    messageThreadId?: number;
    controller: AbortController;
    forumTurn: boolean;
  } | null = null;
  private fileGateway?: FileGateway;
  private fileGatewayKey = "";
  private fileGatewayContext?: { chatId: number; cwd: string; messageThreadId?: number };
  private toolCalls = new Map<string, Promise<ToolResult>>();

  get busy(): boolean { return this.isProcessing; }

  private cachedModels: ModelChoice[] = [];
  private modelEfforts = new Map<string, string[]>();
  private isProcessing = false;
  private stopRequested = false;
  private interruptSent = false;
  private agentTerminal = false;
  private pendingMessage: QueuedMessage | null = null;

  private currentStreamer: Streamer | null = null;
  private currentTurnId: string | undefined;
  private finishTurn: (() => void) | null = null;
  /** Text already pushed to Telegram per item, so a late item/completed adds only the tail. */
  private streamedByItem = new Map<string, string>();
  private lastUsage: { input: number; output: number } | null = null;
  /** Which thread is actually open, and in which app-server instance. */
  private openThread: { id: string; generation: number } | null = null;
  /**
   * Streamer.append is not reentrant — it awaits Telegram calls while mutating
   * its own buffer — so every append from the notification handler is chained
   * onto the previous one instead of being fired and forgotten.
   */
  private appendChain: Promise<void> = Promise.resolve();
  /** Everything streamed during this turn, used to avoid echoing a message twice. */
  private streamedThisTurn = "";
  private reconciliationTimer: ReturnType<typeof setInterval> | null = null;
  private reconciling = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Model/effort actually in force, reported by the server — may differ from the override. */
  private effectiveModel: string | undefined;
  private effectiveEffort: string | undefined;
  private turnError: string | null = null;
  /**
   * Turn ids already reported complete. A turn's completion can land before
   * turn/start returns its id, and a previous turn's completion can land after
   * the next turn is armed — matching on id handles both.
   */
  private finishedTurnIds = new Set<string>();

  constructor(api: Api<RawApi>, projectPath?: string, options: CodexBridgeOptions = {}) {
    this.api = api;
    this.scoped = options.stateScope !== undefined;
    this.statePath = codexStatePath(options.stateScope);
    this.projectPath = projectPath || process.cwd();
    if (options.allowedProjectRoot) {
      this.scope = new ProjectScope(options.allowedProjectRoot);
      this.projectPath = this.scope.directory(this.projectPath);
    }
    this.options = {
      sandboxMode: options.sandboxMode ?? "danger-full-access",
      approvalPolicy: options.approvalPolicy ?? "never",
      toolNotices: options.toolNotices ?? false,
      fileDeliveryMcp: options.fileDeliveryMcp ?? false,
    };
    if (this.scope && this.options.fileDeliveryMcp) this.fileGateway = new FileGateway(async input => {
      const bound = this.fileGatewayContext, active = this.activeDelivery;
      if (!this.fileGatewayKey || input.key !== this.fileGatewayKey || !bound || !active ||
          bound.chatId !== active.chatId || bound.cwd !== active.cwd || bound.messageThreadId !== active.messageThreadId)
        return toolResult(false, "This file tool is no longer attached to the active conversation");
      return this.handleToolCall({ tool: "send_file", threadId: this.sessionId, turnId: this.currentTurnId,
        callId: input.requestId, arguments: input.arguments });
    });
    this.server = new AppServer(
      (notification) => this.handleNotification(notification),
      (message) => console.error(message),
      {
        onToolCall: params => this.handleToolCall(params),
        onDisconnect: (error) => {
          // A dead subprocess cannot deliver turn/completed, so release the turn
          // instead of leaving the bot stuck on isProcessing forever.
          audit("codex.disconnect", { threadId: this.sessionId });
          this.openThread = null;
          this.activeDelivery?.controller.abort();
          if (this.finishTurn) {
            this.turnError = error.message;
            this.finishTurn();
          }
        },
      }
    );
  }

  /** Shuts down the app-server subprocess. The bot keeps it alive; tests do not. */
  close(): void {
    this.activeDelivery?.controller.abort();
    this.server.close();
    void this.fileGateway?.close();
  }

  // ---------------------------------------------------------------- state

  static async loadState(stateScope?: string): Promise<SavedState | null> {
    const path = codexStatePath(stateScope);
    try {
      const data = JSON.parse(await readFile(path, "utf-8"));
      if (data.projectPath) return data;
    } catch {}
    return null;
  }

  saveState(): Promise<void> {
    const data = JSON.stringify({
      sessionId: this.sessionId,
      projectPath: this.projectPath,
      model: this.model,
      effort: this.effort,
    });
    const write = this.stateWrite.then(async () => {
      await mkdir(dirname(this.statePath), { recursive: true, mode: 0o700 });
      const temporaryPath = this.statePath + "." + randomUUID() + ".tmp";
      try {
        await writeFile(temporaryPath, data, { mode: 0o600, flag: "wx" });
        await rename(temporaryPath, this.statePath);
      } catch (error) {
        await unlink(temporaryPath).catch(() => {});
        throw error;
      }
    });
    this.stateWrite = write.catch(error => audit("state.write_failed", { errorType: (error as Error).name }));
    return write;
  }

  clearSession(): void {
    this.sessionId = undefined;
    this.saveState();
  }

  // ------------------------------------------------------------- projects

  /** Metadata commands may spawn a server without starting a turn. */
  private async requestMetadata(method: string, params: Record<string, any>): Promise<any> {
    this.metadataRequests++;
    try { return await this.server.request(method, params); }
    finally {
      this.metadataRequests--;
      if (!this.isProcessing) this.closeIdleServer();
    }
  }

  private closeIdleServer(): void {
    if (this.scoped && this.metadataRequests === 0) this.server.close();
  }

  /**
   * Codex has no per-project folders on disk the way Claude Code does, so the
   * project list is derived from recent threads grouped by working directory.
   */
  async listProjects(): Promise<ProjectInfo[]> {
    let threads: any[];
    try {
      const result = await this.requestMetadata("thread/list", { limit: 100 });
      threads = result?.data ?? [];
    } catch {
      return [];
    }

    const byPath = new Map<string, ProjectInfo>();
    for (const thread of threads) {
      const savedPath = thread?.cwd;
      // Canonicalize old paths too, so directory migrations can preserve history
      // through a compatibility symlink without duplicating /switch entries.
      if (!savedPath || !existsSync(savedPath) || (this.scope && !this.scope.allowsDirectory(savedPath))) continue;
      const path = this.scope ? this.scope.directory(savedPath) : savedPath;
      const activity = new Date((thread.updatedAt ?? thread.createdAt ?? 0) * 1000);
      const existing = byPath.get(path);
      if (existing && existing.lastActivity >= activity) continue;
      byPath.set(path, {
        name: path.split("/").filter(Boolean).pop() || path,
        path,
        encodedName: path,
        lastActivity: activity,
      });
    }

    return [...byPath.values()].sort(
      (a, b) => b.lastActivity.getTime() - a.lastActivity.getTime()
    );
  }

  async resumeLatestSession(): Promise<string | undefined> {
    try {
      if (this.scope) this.projectPath = this.scope.directory(this.projectPath);
      const result = await this.requestMetadata("thread/list", { limit: 100 });
      const match = (result?.data ?? [])
        .filter((thread: any) => {
          if (!this.scope) return thread?.cwd === this.projectPath;
          return thread?.cwd && this.scope.allowsDirectory(thread.cwd) &&
            this.scope.directory(thread.cwd) === this.projectPath;
        })
        .sort((a: any, b: any) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
      this.sessionId = match?.id;
    } catch {
      this.sessionId = undefined;
    }
    return this.sessionId;
  }

  // --------------------------------------------------------------- models

  async getSupportedModels(): Promise<ModelChoice[]> {
    // /model must discover newly released models in a long-lived bot. Keep the
    // previous catalog only as a fallback when the read-only RPC is unavailable.
    try {
      const result = await this.requestMetadata("model/list", { limit: 100 });
      const available = (result?.data ?? []).filter((model: any) => !model.hidden);
      this.modelEfforts.clear();
      for (const model of available) {
        const id = model.id ?? model.model;
        const efforts = (model.supportedReasoningEfforts ?? [])
          .map((entry: any) => entry.reasoningEffort)
          .filter(Boolean);
        if (id && efforts.length) this.modelEfforts.set(id, efforts);
      }
      this.cachedModels = available
        .map((model: any) => ({
          value: model.id ?? model.model,
          displayName: model.displayName ?? model.id ?? model.model,
        }))
        .filter((model: ModelChoice) => model.value);
      return this.cachedModels;
    } catch {
      return this.cachedModels;
    }
  }

  /** Effort levels the model in use actually accepts. */
  async getSupportedEfforts(): Promise<string[]> {
    await this.getSupportedModels();
    const current = this.model ?? this.effectiveModel;
    const forCurrent = current ? this.modelEfforts.get(current) : undefined;
    if (forCurrent?.length) return forCurrent;
    // Unknown model: offer only what every known model supports.
    const lists = [...this.modelEfforts.values()];
    if (lists.length === 0) return [];
    return lists.reduce((common, list) => common.filter((e) => list.includes(e)));
  }

  /**
   * Codex fixes model and effort when the thread starts, so a change only takes
   * effect on the next turn — which is why both are also sent with every
   * `turn/start` as an override.
   */
  async setModel(model: string): Promise<boolean> {
    this.model = model;
    this.saveState();
    return true;
  }

  async setEffort(effort: CodexEffort): Promise<boolean> {
    this.effort = effort;
    this.saveState();
    return true;
  }

  // ------------------------------------------------------------ execution

  /** Queues text behind everything already queued for this turn. */
  private queueAppend(text: string): void {
    const streamer = this.currentStreamer;
    if (!streamer || !text) return;
    this.appendChain = this.appendChain
      .then(() => streamer.append(text))
      .catch((err) => console.error("Streamer append failed:", err));
  }

  async stop(): Promise<boolean> {
    if (!this.isProcessing) return false;
    if (this.activeDelivery?.forumTurn) {
      if (this.agentTerminal) return false;
      if (this.stopRequested) return true;
      this.stopRequested = true;
      this.activeDelivery.controller.abort();
      this.queueAppend("\n\n⛔ Остановлено");
      void this.interruptForumTurn();
      return true;
    }

    if (!this.sessionId || !this.currentTurnId) return false;
    const turnId = this.currentTurnId;
    this.activeDelivery?.controller.abort();
    try {
      await this.server.request("turn/interrupt", {
        threadId: this.sessionId,
        turnId,
      });
    } catch { /* Turn may already have finished. */ }
    if (this.currentTurnId === turnId) {
      this.queueAppend("\n\n⛔ Остановлено");
      this.finishTurn?.();
    }
    return true;
  }

  private async interruptForumTurn(): Promise<void> {
    const turnId = this.currentTurnId;
    const finish = this.finishTurn;
    if (!this.stopRequested || this.interruptSent || !this.sessionId || !turnId || !finish) return;
    this.interruptSent = true;
    try {
      await this.server.request("turn/interrupt", { threadId: this.sessionId, turnId });
    } catch {
      if (this.currentTurnId !== turnId || this.finishTurn !== finish) return;
      // Interrupt outcome is uncertain; stop the server before freeing its slot.
      this.server.close();
      finish();
    }
  }

  async sendMessage(
    chatId: number,
    text: string,
    images?: { data: string; mediaType: string }[],
    messageThreadId?: number,
    onAgentFinished?: () => void,
  ): Promise<void> {
    const forumTurn = onAgentFinished !== undefined;
    const notifyAgentFinished = () => {
      try { onAgentFinished?.(); }
      catch (error) { audit("turn.agent_finished_callback_failed", { errorType: (error as Error).name }); }
    };
    if (this.isProcessing) {
      if (forumTurn) {
        notifyAgentFinished();
        throw new Error("The topic already has an active turn");
      }
      const hadPending = this.pendingMessage !== null;
      audit("turn.queued", { chatId, replaced: hadPending });
      this.pendingMessage = { chatId, text, images, messageThreadId };
      await this.api.sendMessage(
        chatId,
        hadPending
          ? "⏳ Заменил предыдущее ожидающее сообщение. Приступлю, когда закончу текущее."
          : "⏳ Принял. Приступлю, когда закончу текущее.",
        messageThreadId === undefined ? undefined : { message_thread_id: messageThreadId },
      );
      return;
    }

    try { this.prepareFileConnection(chatId, messageThreadId); }
    catch (error) { notifyAgentFinished(); throw error; }
    audit("turn.accepted", { chatId, messageThreadId, chars: text.length, threadId: this.sessionId });
    this.isProcessing = true;
    this.stopRequested = false;
    this.interruptSent = false;
    this.agentTerminal = false;
    this.activeDelivery = { chatId, cwd: this.projectPath, messageThreadId, controller: new AbortController(), forumTurn };
    this.toolCalls.clear();
    this.lastUsage = null;
    this.turnError = null;
    this.streamedByItem.clear();
    this.streamedThisTurn = "";
    this.finishedTurnIds.clear();
    this.appendChain = Promise.resolve();

    const streamer = new Streamer(this.api, chatId, undefined, { messageThreadId, bufferProgress: forumTurn });
    this.currentStreamer = streamer;
    const acknowledgment = (async () => {
      try {
        const ack = await this.api.sendMessage(
          chatId, "⏳ Взял в работу…",
          messageThreadId === undefined ? undefined : { message_thread_id: messageThreadId },
        );
        streamer.useAcknowledgment(ack.message_id);
      } catch {
        // Streamer sends a new message if the acknowledgment failed.
      }
    })();
    const tempImages: string[] = [];
    let statusLine: string | undefined;
    let released = false;
    const releaseAgent = async () => {
      if (!forumTurn || released) return;
      released = true;
      this.agentTerminal = true;
      this.activeDelivery?.controller.abort();
      // Faults and interruptions can leave a local file upload in flight.
      await Promise.allSettled(this.toolCalls.values());
      await this.stateWrite;
      this.closeIdleServer();
      audit("turn.agent_finished", { chatId, messageThreadId, threadId: this.sessionId, turnId: this.currentTurnId });
      notifyAgentFinished();
    };

    try {
      if (!forumTurn) await acknowledgment;
      await this.ensureThread();
      if (this.stopRequested) return;

      const input: Record<string, any>[] = [];
      if (text) input.push({ type: "text", text });
      for (const image of images ?? []) {
        const path = await this.writeTempImage(image);
        tempImages.push(path);
        input.push({ type: "localImage", path });
      }
      if (input.length === 0) input.push({ type: "text", text: "" });
      if (this.stopRequested) return;

      const turnEnded = new Promise<void>((resolve) => {
        this.finishTurn = () => {
          this.agentTerminal = true;
          this.finishTurn = null;
          resolve();
        };
      });

      const turn = await this.server.request("turn/start", {
        threadId: this.sessionId,
        input,
        ...(this.model ? { model: this.model } : {}),
        ...(this.effort ? { effort: this.effort } : {}),
        cwd: this.projectPath,
        approvalPolicy: this.options.approvalPolicy,
        sandboxPolicy: SANDBOX_POLICY[this.options.sandboxMode],
      });
      this.currentTurnId = turn?.turn?.id;
      audit("turn.started", { threadId: this.sessionId, turnId: this.currentTurnId });
      if (this.currentTurnId && this.finishedTurnIds.has(this.currentTurnId)) {
        this.finishTurn?.();
      }
      if (forumTurn) void this.interruptForumTurn();

      this.armIdleWatchdog();
      this.reconciliationTimer = setInterval(() => {
        void this.reconcileTurn().catch(err => audit("turn.reconcile_error", { errorType: err.name }));
      }, 10_000);
      await turnEnded;
      // Completion can arrive without the final item/deltas. Verify durable text
      // before closing Telegram even when the lifecycle notification did arrive.
      try {
        const snapshot = await this.server.request("thread/read", {
          threadId: this.sessionId, includeTurns: true,
        });
        const ended = snapshot?.thread?.turns?.find((t: any) => t.id === this.currentTurnId);
        audit("turn.final_snapshot", { turnId: this.currentTurnId, status: ended?.status,
          itemCount: ended?.items?.length });
        for (const item of ended?.items ?? []) {
          if (item.type === "agentMessage") this.handleNotification({
            method: "item/completed", params: { threadId: this.sessionId, item },
          });
        }
      } catch (err) { audit("turn.final_snapshot_failed", { errorType: (err as Error).name }); }

      if (this.turnError) this.queueAppend(`\n\nError: ${this.turnError}`);
      statusLine = this.buildStatusLine();
    } catch (err: any) {
      // A timed-out turn/start can have started execution on the server.
      if (forumTurn) this.server.close();
      this.queueAppend(`\n\nBridge error: ${err?.message || err}`);
    } finally {
      this.clearIdleWatchdog();
      if (this.reconciliationTimer) clearInterval(this.reconciliationTimer);
      this.reconciliationTimer = null;
      this.finishTurn = null;
      await releaseAgent();
      // Drain queued appends before closing the message, or the tail is lost.
      audit("turn.finalizing", { threadId: this.sessionId, turnId: this.currentTurnId });
      try {
        await acknowledgment;
        await this.appendChain.catch(() => {});
        await streamer.finalize(statusLine);
      } catch (err) {
        audit("turn.delivery_failed", { errorType: (err as Error).name });
      }
      this.currentStreamer = null;
      audit("turn.finished", { threadId: this.sessionId, turnId: this.currentTurnId });
      this.currentTurnId = undefined;
      this.activeDelivery?.controller.abort();
      this.activeDelivery = null;
      this.isProcessing = false;
      this.closeIdleServer();
      for (const path of tempImages) await unlink(path).catch(() => {});

      const next = this.pendingMessage;
      if (next) {
        this.pendingMessage = null;
        this.sendMessage(next.chatId, next.text, next.images, next.messageThreadId).catch((err) => {
          console.error("Queued sendMessage error:", err);
        });
      }
    }
  }

  // ------------------------------------------------------------- internals

  private prepareFileConnection(chatId: number, messageThreadId?: number): void {
    if (this.scope) this.projectPath = this.scope.directory(this.projectPath);
    const bound = this.fileGatewayContext;
    if (!bound || (bound.chatId === chatId && bound.cwd === this.projectPath &&
        bound.messageThreadId === messageThreadId && this.openThread?.id === this.sessionId)) return;

    // A loaded thread retains its MCP process even when thread/resume receives
    // new configuration. Rotate the app-server before arming the next turn, so
    // returning to that thread cannot reuse its old gateway key. History stays
    // on disk and is resumed normally; previous destinations remain revoked.
    this.fileGatewayKey = "";
    this.fileGatewayContext = undefined;
    this.server.close();
    this.openThread = null;
  }

  private async ensureThread(): Promise<void> {
    if (this.scope) this.projectPath = this.scope.directory(this.projectPath);
    await this.server.start();

    // A thread already open in this app-server needs nothing: resuming it again
    // trips the "thread already has an active writer" conflict. The id must match
    // too — /switch swaps sessionId for a thread this process has never opened.
    if (
      this.sessionId &&
      this.openThread?.id === this.sessionId &&
      this.openThread.generation === this.server.generation
    ) {
      return;
    }

    const fileConfig: Record<string, any> = {};
    if (this.fileGateway) {
      this.fileGatewayKey = randomUUID();
      const active = this.activeDelivery;
      this.fileGatewayContext = active ? { chatId: active.chatId, cwd: active.cwd, messageThreadId: active.messageThreadId } : undefined;
      fileConfig["mcp_servers.vibecodex_files"] = {
        command: process.execPath,
        args: [fileURLToPath(new URL("../../../node_modules/tsx/dist/cli.mjs", import.meta.url)),
          fileURLToPath(new URL("../file-mcp.ts", import.meta.url))],
        env: { VIBECODEX_FILE_SOCKET: await this.fileGateway.start(), VIBECODEX_FILE_KEY: this.fileGatewayKey },
        startup_timeout_sec: 20, tool_timeout_sec: 150, enabled: true, required: true,
      };
    }

    if (this.sessionId) {
      try {
        if (this.scope) {
          const saved = await this.server.request("thread/read", { threadId: this.sessionId, includeTurns: false });
          if (this.scope.directory(saved?.thread?.cwd ?? "") !== this.projectPath) {
            throw new Error("Saved session belongs to another project");
          }
        }
        await this.server.request("thread/resume", {
          threadId: this.sessionId,
          cwd: this.projectPath,
          ...(this.scope ? { developerInstructions: FILE_DELIVERY_INSTRUCTIONS } : {}),
          ...(this.fileGateway ? { config: fileConfig } : {}),
        });
        this.openThread = { id: this.sessionId, generation: this.server.generation };
        return;
      } catch (err) {
        console.error(`Could not resume thread ${this.sessionId}, starting a new one:`, err);
        this.sessionId = undefined;
      }
    }

    const result = await this.server.request("thread/start", {
      cwd: this.projectPath,
      approvalPolicy: this.options.approvalPolicy,
      sandbox: this.options.sandboxMode,
      ...(this.scope ? { developerInstructions: FILE_DELIVERY_INSTRUCTIONS,
        ...(this.fileGateway ? { config: fileConfig } : { dynamicTools: [SEND_FILE_TOOL] }) } : {}),
      ...(this.model ? { model: this.model } : {}),
    });
    this.sessionId = result?.thread?.id;
    if (!this.sessionId) throw new Error("app-server did not return a thread id");
    this.effectiveModel = result?.thread?.model ?? this.effectiveModel;
    this.effectiveEffort = result?.thread?.reasoningEffort ?? this.effectiveEffort;
    this.openThread = { id: this.sessionId, generation: this.server.generation };
    this.saveState();
  }

  private async writeTempImage(image: { data: string; mediaType: string }): Promise<string> {
    const extension = image.mediaType.split("/")[1] || "jpg";
    const path = join(tmpdir(), `vibeide-img-${Date.now()}-${Math.random().toString(36).slice(2)}.${extension}`);
    await writeFile(path, Buffer.from(image.data, "base64"));
    return path;
  }

  private async handleToolCall(params: Record<string, any>): Promise<ToolResult> {
    const context = this.activeDelivery;
    if (params.tool !== "send_file" || params.namespace || !this.scope) return toolResult(false, "Unknown tool");
    if (!context || context.controller.signal.aborted || !this.isProcessing || !this.finishTurn ||
        !this.currentTurnId || params.threadId !== this.sessionId || params.turnId !== this.currentTurnId ||
        typeof params.callId !== "string" || !params.callId) {
      return toolResult(false, "File delivery is only available in the current active Telegram turn");
    }
    const key = `${params.threadId}:${params.turnId}:${params.callId}`;
    const previous = this.toolCalls.get(key);
    if (previous) return previous;
    const delivery = sendProjectFile(this.api, this.scope, context.chatId, context.cwd, params.arguments, context.controller.signal, context.messageThreadId)
      .then(sent => toolResult(true, JSON.stringify({ delivered: true, ...sent })))
      .catch((error: Error) => toolResult(false, error.message));
    this.toolCalls.set(key, delivery);
    return delivery;
  }

  private handleNotification({ method, params }: AppServerNotification): void {
    if (params.threadId && this.sessionId && params.threadId !== this.sessionId) {
      audit("codex.dropped_event", { method, threadId: params.threadId, expectedThreadId: this.sessionId });
      return;
    }
    if (this.idleTimer) this.armIdleWatchdog();
    const streamer = this.currentStreamer;
    // Deltas are intentionally excluded: log lifecycle and metadata, never content.
    if (method !== "item/agentMessage/delta") audit("codex.event", {
      method, threadId: params.threadId, turnId: params.turn?.id ?? params.turnId,
      itemId: params.item?.id, itemType: params.item?.type, status: params.turn?.status,
      willRetry: params.willRetry,
    });

    switch (method) {
      case "turn/started": {
        if (this.isProcessing && this.finishTurn) {
          this.currentTurnId = params.turn?.id ?? params.turnId;
          if (this.activeDelivery?.forumTurn) void this.interruptForumTurn();
        }
        return;
      }
      case "item/agentMessage/delta": {
        if (!streamer || !params.delta) return;
        const itemId: string = params.itemId ?? "";
        this.streamedByItem.set(itemId, (this.streamedByItem.get(itemId) ?? "") + params.delta);
        this.streamedThisTurn += params.delta;
        this.queueAppend(params.delta);
        return;
      }

      case "item/started": {
        if (!streamer || !this.options.toolNotices) return;
        const item = params.item ?? {};
        if (item.type === "commandExecution" && item.command) {
          this.queueAppend(`\n\n🔧 ${String(item.command).slice(0, 120)}\n`);
        }
        return;
      }

      case "item/completed": {
        const item = params.item ?? {};
        if (item.type !== "agentMessage" || !streamer) return;
        // Deltas usually cover the whole message; append only what is missing so
        // a model that skips streaming still produces a complete answer.
        const streamed = this.streamedByItem.get(item.id ?? "") ?? "";
        const full: string = item.text ?? "";
        if (!full) return;
        if (full.startsWith(streamed)) {
          const tail = full.slice(streamed.length);
          if (tail) this.queueAppend(tail);
        } else if (!this.streamedThisTurn.includes(full)) {
          // Deltas and the final item disagree, and this text is genuinely new.
          this.queueAppend(full);
          this.streamedThisTurn += full;
        }
        this.streamedByItem.set(item.id ?? "", full);
        return;
      }

      case "thread/settings/updated": {
        const settings = params.threadSettings ?? {};
        if (settings.model) this.effectiveModel = settings.model;
        if (settings.reasoningEffort) this.effectiveEffort = settings.reasoningEffort;
        return;
      }

      case "thread/tokenUsage/updated": {
        const total = params.tokenUsage?.total;
        if (total) {
          this.lastUsage = {
            input: total.inputTokens ?? 0,
            output: total.outputTokens ?? 0,
          };
        }
        return;
      }

      case "error": {
        this.turnError = params.error?.message ?? "unknown error";
        // willRetry means Codex handles it internally and keeps streaming;
        // finishing here would finalize the message and lose the retried output.
        if (!params.willRetry && !this.activeDelivery?.forumTurn) this.finishTurn?.();
        return;
      }

      case "turn/completed": {
        const status: string | undefined = params.turn?.status;
        if (status === "failed") {
          this.turnError = params.turn?.error?.message ?? "turn failed";
        }
        const turnId: string | undefined = params.turn?.id ?? params.turnId;
        if (!turnId) {
          this.finishTurn?.();
          return;
        }
        this.finishedTurnIds.add(turnId);
        if (turnId === this.currentTurnId) this.finishTurn?.();
        return;
      }
    }
  }

  /** Recover a terminal turn whose notification or final deltas were lost. */
  private async reconcileTurn(): Promise<void> {
    if (this.reconciling || !this.sessionId || !this.currentTurnId || !this.finishTurn) return;
    const threadId = this.sessionId;
    const turnId = this.currentTurnId;
    this.reconciling = true;
    try {
      const result = await this.server.request("thread/read", { threadId, includeTurns: true });
      if (threadId !== this.sessionId || turnId !== this.currentTurnId || !this.finishTurn) return;
      const turn = result?.thread?.turns?.find((t: any) => t.id === turnId);
      audit("turn.reconcile", { threadId, turnId, status: turn?.status,
        itemCount: turn?.items?.length });
      if (!turn || !(
        ["completed", "failed"].includes(turn.status) ||
        (this.activeDelivery?.forumTurn && this.stopRequested && turn.status === "interrupted")
      )) return;
      // Replay complete agent items through the same per-item deduplication path.
      for (const item of turn.items ?? []) {
        if (item.type === "agentMessage") this.handleNotification({
          method: "item/completed", params: { threadId, turnId, item },
        });
      }
      audit("turn.recovered", { threadId, turnId, status: turn.status });
      this.handleNotification({ method: "turn/completed", params: { threadId, turn } });
    } finally { this.reconciling = false; }
  }

  /**
   * Releases a turn that has gone completely silent. Long tasks keep emitting
   * notifications, so prolonged silence means something was lost, not slow.
   */
  private armIdleWatchdog(): void {
    this.clearIdleWatchdog();
    this.idleTimer = setTimeout(() => {
      const finish = this.finishTurn;
      if (!finish) return;
      audit("turn.idle_timeout", { threadId: this.sessionId, turnId: this.currentTurnId });
      if (this.activeDelivery?.forumTurn) this.server.close();
      this.turnError = "Codex молчит 15 минут — ход прерван";
      finish();
    }, 15 * 60_000);
  }

  private clearIdleWatchdog(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private buildStatusLine(): string {
    const parts: string[] = [];
    const model = this.model ?? this.effectiveModel;
    const effort = this.effort ?? this.effectiveEffort;
    if (model) parts.push(model);
    if (effort) parts.push(effort);

    if (this.lastUsage) {
      const format = (n: number) =>
        n >= 1_000_000 ? (n / 1_000_000).toFixed(1) + "M" : n >= 1_000 ? (n / 1_000).toFixed(0) + "k" : String(n);
      parts.push(`${format(this.lastUsage.input)}↓ ${format(this.lastUsage.output)}↑`);
    }

    return parts.length > 0 ? `\`${parts.join(" · ")}\`` : "";
  }
}
