import { mkdirSync, writeFileSync, renameSync, unlinkSync, readdirSync, readFileSync } from "fs";
import { join, basename } from "path";
import type { Api, RawApi } from "grammy";
import { stateFile } from "./state.js";
import { audit } from "./audit.js";

function directory(): string { return stateFile("pending-delivery"); }
function path(chatId: number, messageId: number): string {
  return join(directory(), `${chatId}-${messageId}.json`);
}

/** Durable latest text, private and local; removed after confirmed delivery. */
export function rememberDelivery(chatId: number, messageId: number, text: string): void {
  mkdirSync(directory(), { recursive: true, mode: 0o700 });
  const target = path(chatId, messageId);
  writeFileSync(target + ".tmp", JSON.stringify({ chatId, messageId, text }), { mode: 0o600 });
  renameSync(target + ".tmp", target);
}
export function forgetDelivery(chatId: number, messageId: number): void {
  try { unlinkSync(path(chatId, messageId)); } catch (err: any) {
    if (err.code !== "ENOENT") throw err;
  }
}

export async function recoverDeliveries(api: Api<RawApi>): Promise<void> {
  let files: string[];
  try { files = readdirSync(directory()).filter(f => f.endsWith(".json")); } catch { return; }
  for (const file of files) {
    try {
      const pending = JSON.parse(readFileSync(join(directory(), basename(file)), "utf8"));
      const text = (pending.text || "Ответ не был завершён.").slice(0, 3700) +
        "\n\n⚠️ Доставка ответа была прервана. Если задача не закончена, попроси продолжить.";
      let delivered = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await api.editMessageText(pending.chatId, pending.messageId, text);
          delivered = true;
          break;
        } catch (err: any) {
          audit("recovery.telegram_error", { messageId: pending.messageId,
            code: err.error_code, retryAfter: err.parameters?.retry_after, attempt });
          if (/message is not modified/i.test(err.description ?? "")) { delivered = true; break; }
          const seconds = err.parameters?.retry_after;
          if (typeof seconds !== "number" || seconds > 30) break;
          await new Promise(resolve => setTimeout(resolve, (seconds + 1) * 1000));
        }
      }
      audit("recovery.result", { messageId: pending.messageId, delivered });
      if (delivered) forgetDelivery(pending.chatId, pending.messageId);
    } catch (err) { audit("recovery.failed", { file, errorType: (err as Error).name }); }
  }
}
