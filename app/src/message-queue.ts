import type { Api, RawApi } from "grammy";
import { audit } from "./audit.js";

interface QueuedMessage {
  chatId: number;
  text: string;
  images?: { data: string; mediaType: string }[];
  messageThreadId?: number;
}

// Telegram delivers albums as separate messages. Keep captions, files and
// subsequent instructions in arrival order while the agent is busy.
export class MessageQueue {
  private readonly items: QueuedMessage[] = [];

  async enqueue(api: Api<RawApi>, message: QueuedMessage) {
    const { chatId, messageThreadId } = message;
    const full = this.items.length >= 32;
    if (!full) this.items.push(message);
    audit(full ? "turn.queue_full" : "turn.queued", { chatId, depth: this.items.length });
    await api.sendMessage(chatId, full
      ? "Очередь заполнена. Это сообщение не принято, пришли его позже."
      : `⏳ Принял. В очереди сообщений — ${this.items.length}.`,
      { message_thread_id: messageThreadId }
    ).catch(() => audit("turn.queue_notice_failed"));
  }

  shift() { return this.items.shift(); }
}
