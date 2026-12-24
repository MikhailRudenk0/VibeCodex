import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, utimes, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { Api } from "grammy";
import { createBot } from "../app/src/bot.js";
import { CodexBridge } from "../app/src/codex/bridge.js";
import { inspectInbox } from "../app/src/incoming-document.js";
import { MessageQueue } from "../app/src/message-queue.js";
import { instancePath, stateFile } from "../app/src/state.js";

const dir = await mkdtemp(join(tmpdir(), "vibe-incoming-"));
process.env.VIBEIDE_STATE_DIR = dir;
const token = "123:fake-private-token";
const me = { id: 123, username: "test_bot", first_name: "Test", is_bot: true } as const;
const calls: any[][] = [], notices: any[] = [];
const originalFetch = globalThis.fetch;
const getMe = Api.prototype.getMe;
const { resumeLatestSession, sendMessage } = CodexBridge.prototype;
const data = Buffer.from("%PDF-1.4\n% synthetic\n%%EOF");
let downloads = 0, lookups = 0, id = 0;
try {
  Api.prototype.getMe = async () => me as any;
  CodexBridge.prototype.resumeLatestSession = async () => undefined;
  CodexBridge.prototype.sendMessage = async (...args) => { calls.push(args); };
  const bot = await createBot({
    instance: "test", telegramBotToken: token, allowedUserIds: [1], projectPath: dir,
    provider: "codex", codex: { sandboxMode: "read-only", approvalPolicy: "never", toolNotices: false },
  });
  bot.botInfo = me as any;
  bot.api.config.use(async (_prev, method, params: any) => {
    if (method === "getFile") {
      lookups++;
      if (params.file_id === "tooBig") return { ok: false, error_code: 400, description: "Bad Request: file is too big" };
      return { ok: true, result: { file_id: params.file_id,
        file_path: params.file_id === "missing" ? undefined : "documents/" + params.file_id } };
    }
    assert.equal(method, "sendMessage");
    notices.push(params);
    return { ok: true, result: { message_id: notices.length } };
  });
  globalThis.fetch = async (url, opts) => {
    downloads++;
    assert(opts?.signal);
    assert.equal(opts.redirect, "error");
    assert(String(url).startsWith(`https://api.telegram.org/file/bot${token}/documents/`));
    const key = String(url).split("/").at(-1);
    if (key === "error") throw Error(String(url));
    if (key === "http") return new Response("no", { status: 404 });
    if (key === "large") return new Response(new Uint8Array(20 * 1024 * 1024 + 1));
    if (key === "empty") return new Response("");
    if (key === "txt") return new Response("формула");
    return new Response(new ReadableStream({
      start(c) { c.enqueue(data.subarray(0, 9)); c.enqueue(data.subarray(9)); c.close(); },
    }));
  };

  function send(key: string, extra = {}, from = 1, caption?: string) {
    return bot.handleUpdate({ update_id: ++id, message: {
      message_id: id, date: 1, chat: { id: 42, type: "private", first_name: "Test" },
      from: { id: from, is_bot: false, first_name: "User" }, message_thread_id: 7, caption,
      document: { file_id: key, file_unique_id: key, file_name: "../конспект\n.PDF", ...extra },
    } } as any);
  }
  await send("ignored", {}, 77);
  assert.deepEqual([lookups, downloads, notices.length, calls.length], [0, 0, 0, 0]);
  await send("oversize", { file_size: 20 * 1024 * 1024 + 1 });
  assert.equal(lookups, 0);
  assert.match(notices[0].text, /20 МБ/);
  await send("one", { file_size: data.length }, 1, "Сохрани до следующего сообщения");
  await send("two");
  await send("txt", { file_name: "text.txt" });
  assert.equal(calls.length, 3);
  const files = calls.map(([chat, text, images, topic]) => {
    assert.deepEqual([chat, images, topic], [42, undefined, 7]);
    assert(!text.includes(token));
    return JSON.parse(text.split("\n")[1]);
  });
  assert(calls[0][1].endsWith("Сохрани до следующего сообщения"));
  assert.match(calls[1][1], /без подписи/);
  assert.equal(files[0].name, "../конспект\n.PDF");
  assert.notEqual(files[0].path, files[1].path);
  const inbox = instancePath("incoming");
  assert.equal((await stat(inbox)).mode & 0o777, 0o700);
  for (const { path, bytes } of files.slice(0, 2)) {
    assert.equal(dirname(path), inbox);
    assert(path.endsWith(".pdf"));
    assert.deepEqual(await readFile(path), data);
    assert.equal(bytes, data.length);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  }
  assert.equal(await readFile(files[2].path, "utf8"), "формула");
  for (const key of ["missing", "tooBig", "error", "http", "empty", "large", "short"]) {
    await send(key, key === "short" ? { file_size: data.length + 1 } : {});
  }
  assert.equal(notices.length, 8);
  assert(notices.every(n => n.chat_id === 42 && n.message_thread_id === 7 && !n.text.includes(token)));
  assert.equal(calls.length, 3);
  assert.equal((await readdir(inbox)).length, 3, "no partial downloads");
  const audit = await readFile(stateFile("audit"), "utf8");
  assert(!audit.includes(token) && !audit.includes("конспект") && !audit.includes("Сохрани"));
  await writeFile(join(inbox, "unrelated"), "keep");
  await utimes(join(inbox, "unrelated"), 1, 1);
  await utimes(files[0].path, 1, 1);
  assert.equal((await inspectInbox()).count, 2);
  assert.equal(await readFile(join(inbox, "unrelated"), "utf8"), "keep");
  await assert.rejects(stat(files[0].path), { code: "ENOENT" });
  await truncate(files[1].path, 512 * 1024 * 1024);
  const before = downloads;
  await send("full");
  assert.match(notices.at(-1).text, /заполнено/);
  assert.equal(downloads, before);

  const queue = new MessageQueue();
  for (let i = 0; i < 33; i++) await queue.enqueue(bot.api, { chatId: 42, text: String(i) });
  assert.match(notices.at(-1).text, /не принято/);
  for (let i = 0; i < 32; i++) assert.equal(queue.shift()?.text, String(i));
  assert.equal(queue.shift(), undefined);
  console.log("PASS: authorized Telegram documents, captions, duplicate names, private storage, limits, failures, retention and queue overflow");
} finally {
  globalThis.fetch = originalFetch;
  Api.prototype.getMe = getMe;
  CodexBridge.prototype.resumeLatestSession = resumeLatestSession;
  CodexBridge.prototype.sendMessage = sendMessage;
  await rm(dir, { recursive: true, force: true });
}
