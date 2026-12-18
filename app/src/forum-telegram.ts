import type { Api, RawApi, Transformer } from "grammy";
import { audit } from "./audit.js";

type RequestSignal = Parameters<Transformer>[3];

interface Timing {
  writeGapMs: number;
  messageGapMs: number;
  retryBufferMs: number;
}

const DEFAULT_TIMING: Timing = {
  writeGapMs: 1100,
  messageGapMs: 3100,
  retryBufferMs: 1000,
};

const FORUM_PROGRESS = Symbol("forum progress edit");

class ForumProgressDeferred extends Error {}

export async function tryEditForumProgress(
  api: Api<RawApi>, chatId: number, messageId: number, text: string,
): Promise<boolean> {
  const options = { parse_mode: undefined, [FORUM_PROGRESS]: true };
  try {
    await api.editMessageText(chatId, messageId, text, options);
    return true;
  } catch (error) {
    if (error instanceof ForumProgressDeferred) return false;
    throw error;
  }
}

interface WaitingWrite {
  createsMessage: boolean;
  grant(): void;
}

function abortedWrite(): Error {
  const error = new Error("Telegram request aborted while waiting for the group limiter");
  error.name = "AbortError";
  return error;
}

/** Rate limits the start of writes. A slow upload does not hold up unrelated edits. */
class GroupWritePacer {
  private readonly waiting: WaitingWrite[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private nextWriteAt = 0;
  private nextMessageAt = 0;
  private pauseUntil = 0;

  constructor(private readonly timing: Timing) {}

  /** Progress can use an idle edit slot, but never joins the delivery queue. */
  tryProgress(): boolean {
    const now = performance.now();
    if (this.waiting.length || now < Math.max(this.pauseUntil, this.nextWriteAt)) return false;
    this.nextWriteAt = now + this.timing.writeGapMs;
    return true;
  }

  wait(createsMessage: boolean, signal?: RequestSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortedWrite());
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const index = this.waiting.indexOf(write);
        if (index < 0) return;
        this.waiting.splice(index, 1);
        signal?.removeEventListener("abort", onAbort);
        reject(abortedWrite());
        this.dispatch();
      };
      const write: WaitingWrite = {
        createsMessage,
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiting.push(write);
      this.dispatch();
    });
  }

  pause(retryAfter: number): void {
    this.pauseUntil = Math.max(
      this.pauseUntil,
      performance.now() + retryAfter * 1000 + this.timing.retryBufferMs,
    );
    this.dispatch();
  }

  private readyAt(write: WaitingWrite): number {
    return Math.max(this.pauseUntil, this.nextWriteAt, write.createsMessage ? this.nextMessageAt : 0);
  }

  private dispatch(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    while (this.waiting.length) {
      const now = performance.now();
      const index = this.waiting.findIndex(write => this.readyAt(write) <= now);
      if (index < 0) {
        const earliest = this.waiting.reduce((time, write) => Math.min(time, this.readyAt(write)), Infinity);
        const delay = Math.min(2 ** 31 - 1, Math.max(1, Math.ceil(earliest - now)));
        this.timer = setTimeout(() => this.dispatch(), delay);
        return;
      }
      const [write] = this.waiting.splice(index, 1);
      this.nextWriteAt = now + this.timing.writeGapMs;
      if (write.createsMessage) this.nextMessageAt = now + this.timing.messageGapMs;
      write.grant();
    }
  }
}

/** One limiter per bot and forum chat, shared with every grammY context API. */
export function installForumTelegramLimiter(
  api: Api<RawApi>,
  chatId: number,
  timing: Timing = DEFAULT_TIMING,
): void {
  const pacer = new GroupWritePacer(timing);
  api.config.use(async (prev, method, payload, signal) => {
    // These are the chat-writing methods used by VibeCodex. Reads and callback
    // acknowledgements do not compete for the group's messaging budget.
    const createsMessage = method === "sendMessage" || method === "sendDocument";
    if ((!createsMessage && method !== "editMessageText")
        || !("chat_id" in (payload as object))
        || String((payload as { chat_id: number | string }).chat_id) !== String(chatId)) {
      return prev(method, payload, signal);
    }
    const request = { ...payload } as typeof payload & {
      message_thread_id?: number;
      [FORUM_PROGRESS]?: boolean;
    };
    const progress = method === "editMessageText" && request[FORUM_PROGRESS] === true;
    delete request[FORUM_PROGRESS];
    // grammY's ctx.reply inherits the topic ID. Telegram selects General by omission.
    if (request.message_thread_id === 1) delete request.message_thread_id;

    for (let attempt = 0; ; attempt++) {
      if (progress) {
        if (!pacer.tryProgress()) throw new ForumProgressDeferred();
      } else {
        await pacer.wait(createsMessage, signal);
      }
      if (signal?.aborted) throw abortedWrite();
      // Only a definite Telegram 429 is safe to retry. Network failures and
      // aborts can leave delivery uncertain, so they propagate to the caller.
      const response = await prev(method, request, signal);
      if (response.ok || response.error_code !== 429) return response;
      const retryAfter = response.parameters?.retry_after;
      if (typeof retryAfter !== "number" || !Number.isFinite(retryAfter) || retryAfter < 0) return response;
      pacer.pause(retryAfter);
      audit("telegram.forum_rate_limit", { chatId, method, attempt, retryAfter });
      if (progress) throw new ForumProgressDeferred();
      if (attempt === 2) return response;
    }
  });
}
