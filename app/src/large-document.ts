import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseFileId, parseUniqueFileId, tdFileId } from "@mtcute/file-id";
import type { Context, Filter } from "grammy";
import { instancePath } from "./state.js";

type DocumentContext = Filter<Context, "message:document">;
export type LargeDownload = (ctx: DocumentContext) => AsyncIterable<Uint8Array>;

const python = fileURLToPath(new URL("../../.venv/bin/python", import.meta.url));
const script = fileURLToPath(new URL("../../scripts/large_document.py", import.meta.url));

export function documentRequest(ctx: DocumentContext) {
  const { document, message_id } = ctx.message;
  const unique = parseUniqueFileId(document.file_unique_id);
  if (unique.type !== tdFileId.UniqueFileIdType.Document) throw new Error("Expected document");
  // Unknown file_id versions can still be resolved by exact message and document ID.
  let decoded;
  try { decoded = parseFileId(document.file_id); } catch { /* refresh from Telegram */ }
  const location = decoded?.location;
  if (location && (location._ !== "common" || !unique.id.equals(location.id)))
    throw new Error("File IDs disagree");
  const remote = decoded?.fileReference?.length && location?._ === "common" ? {
    dcId: decoded.dcId, accessHash: location.accessHash.toString(),
    reference: Buffer.from(decoded.fileReference).toString("base64"),
  } : null;
  return {
    docId: unique.id.toString(), remote, size: document.file_size ?? null,
    chatId: ctx.chat.id, senderId: ctx.from.id, messageId: message_id,
  };
}

export function largeDocumentSource(token: string, apiFile: string): LargeDownload {
  return async function* (ctx) {
    const input = JSON.stringify({ ...documentRequest(ctx), token, apiFile, sessionDir: instancePath("mtproto") });
    // The bot token and file reference must never appear in argv, the environment or logs.
    const child = spawn(python, ["-IB", script], {
      stdio: ["pipe", "pipe", "ignore"], timeout: 180_000, killSignal: "SIGKILL",
      env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
    });
    const done = new Promise<boolean>((resolve) => {
      child.once("error", () => resolve(false));
      child.once("close", code => resolve(code === 0));
    });
    child.stdin.on("error", () => { /* early exit is checked below */ });
    try {
      child.stdin.end(input);
      for await (const chunk of child.stdout) yield chunk;
      if (!await done) throw new Error("Telegram document download failed");
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
      await done;
    }
  };
}
