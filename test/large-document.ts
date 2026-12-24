import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tdFileId, toFileId, toUniqueFileId } from "@mtcute/file-id";
import Long from "long";
import { documentRequest } from "../app/src/large-document.js";
import { receiveDocument, inspectInbox } from "../app/src/incoming-document.js";

const dir = await mkdtemp(join(tmpdir(), "vibe-large-"));
process.env.VIBEIDE_STATE_DIR = dir;
const MiB = 1024 * 1024;
const loc = {
  type: tdFileId.FileType.Document, dcId: 2, fileReference: Buffer.from("abc"),
  location: { _: "common" as const, id: Long.fromString("7210000000000000001"),
    accessHash: Long.fromString("-6300000000000000002") },
};
const doc = { file_id: toFileId(loc), file_unique_id: toUniqueFileId(loc), file_name: "book.pdf",
  file_size: 30 * MiB as number | undefined };
const replies: string[] = [];
let cloud = 0, direct = 0, bytes = 30 * MiB, interrupt = false;
const ctx: any = {
  chat: { id: 20 }, from: { id: 10 },
  message: { document: doc, message_id: 7, caption: "PDF" },
  api: { async getFile() {
    cloud++;
    if (doc.file_size === undefined) throw { description: "Bad Request: file is too big" };
    return { file_path: "documents/a.pdf", file_size: doc.file_size };
  } },
  async reply(text: string) { replies.push(text); },
};
async function* large() {
  direct++;
  const chunk = Buffer.alloc(MiB, 42);
  for (let i = 0; i < bytes; i += MiB) yield chunk.subarray(0, Math.min(bytes - i, MiB));
  if (interrupt) throw Error("synthetic transport error");
}
const fetch = globalThis.fetch;
globalThis.fetch = async () => new Response(new Uint8Array(20 * MiB));
const receive = () => receiveDocument(ctx, "synthetic", large);
try {
  assert.deepEqual(documentRequest(ctx), {
    docId: loc.location.id.toString(), remote: { dcId: 2, accessHash: loc.location.accessHash.toString(), reference: "YWJj" },
    size: 30 * MiB, senderId: 10, chatId: 20, messageId: 7,
  });
  doc.file_id = "unknown";
  assert.equal(documentRequest(ctx).remote, null);
  doc.file_id = toFileId({ ...loc, location: { ...loc.location, id: Long.ONE } });
  assert.throws(() => documentRequest(ctx), /disagree/);
  doc.file_id = toFileId(loc);

  for (const n of [20 * MiB, 20 * MiB + 1, 30 * MiB, undefined]) {
    doc.file_size = n;
    bytes = n ?? 21 * MiB;
    const text = await receive();
    assert(text?.endsWith("PDF"));
    const saved = JSON.parse(text.split("\n")[1]);
    assert.equal((await stat(saved.path)).size, bytes);
  }
  assert.deepEqual([cloud, direct, replies.length], [2, 3, 0]);
  doc.file_size = 30 * MiB + 1;
  assert.equal(await receive(), undefined);
  assert.match(replies.at(-1)!, /30 МБ/);
  assert.deepEqual([cloud, direct], [2, 3]);
  doc.file_size = undefined;
  bytes = 30 * MiB + 1;
  assert.equal(await receive(), undefined);
  assert.match(replies.at(-1)!, /30 МБ/);
  doc.file_size = 24 * MiB;
  bytes = 23 * MiB;
  assert.equal(await receive(), undefined);
  interrupt = true;
  bytes = 24 * MiB;
  assert.equal(await receive(), undefined);
  const inbox = await inspectInbox();
  assert.equal((await readdir(inbox.dir)).length, 4, "partial and failed files removed");
  console.log("PASS: file references, 20/30 MiB boundaries, missing size, partial downloads and transport errors");
} finally {
  globalThis.fetch = fetch;
  await rm(dir, { recursive: true, force: true });
}
