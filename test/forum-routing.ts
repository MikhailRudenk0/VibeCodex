import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Bot } from "grammy";
import { createBot } from "../app/src/bot.js";
import type { Config } from "../app/src/config.js";
import { CodexBridge } from "../app/src/codex/bridge.js";
import { ForumQueue } from "../app/src/forum-queue.js";

function barrier() {
  let release!: () => void;
  const until = new Promise<void>(resolve => { release = resolve; });
  return { until, release };
}

const tmp = await mkdtemp(join(tmpdir(), "vibecodex-forum-"));
process.env.VIBEIDE_STATE_DIR = tmp;
const chatId = -1001234567890;
const token = "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const botUser = { id: 100, is_bot: true, first_name: "Test", username: "TestBot" };
const bot = new Bot(token, {botInfo: botUser as any});
const calls: string[] = [];
const notices: { text: string; message_thread_id?: number; reply_parameters?: { message_id: number } }[] = [];
bot.api.config.use(async (_next, method) => {
  calls.push(method);
  return {ok: true, result: method === "getMe" ? botUser : true} as any;
});
const topics = new Map<number, { projectPath: string; resumeLegacy: boolean }>();
for (const n of [1, 2, 3, 4, 5]) {
  const projectPath = join(tmp, String(n));
  await mkdir(projectPath);
  topics.set(n, {projectPath, resumeLegacy: n === 1});
}
const config: Config = {
  instance: "test", telegramBotToken: token, allowedUserIds: [17],
  projectPath: tmp, allowedProjectRoot: tmp, provider: "codex",
  codex: {sandboxMode: "read-only", approvalPolicy: "never", toolNotices: false},
  forum: {chatId, maxConcurrent: 2, topics},
};
await writeFile(join(tmp, "state-codex-test.json"), JSON.stringify({
  projectPath: topics.get(1)!.projectPath, sessionId: "existing",
}));
const starts: {
  bridge: CodexBridge; text: string; topic?: number; finish: () => void; delivered: () => void;
}[] = [];
const stopped: CodexBridge[] = [];
const sendMessage = CodexBridge.prototype.sendMessage;
const stop = CodexBridge.prototype.stop;
CodexBridge.prototype.sendMessage = async function (_chat, text, _images, topic, finished) {
  (this as any).isProcessing = true;
  const agent = barrier();
  const telegram = barrier();
  starts.push({bridge: this, text, topic, finish: agent.release, delivered: telegram.release});
  await agent.until;
  finished?.();
  await telegram.until;
  (this as any).isProcessing = false;
};
CodexBridge.prototype.stop = async function () { stopped.push(this); return true; };

let id = 0;
const message = (topic: number, text: string, user = 17, command = false) => {
  const updateId = ++id;
  return {
    update_id: updateId,
    message: {
      message_id: updateId, date: 1, chat: {id: chatId, type: "supergroup", title: "Test"},
      from: {id: user, is_bot: false, first_name: "Guest"}, text,
      ...(topic !== 1 ? {is_topic_message: true, message_thread_id: topic} : {}),
      ...(command ? {entities: [{type: "bot_command", offset: 0, length: text.length}]} : {}),
    },
  } as any;
};
try {
  const running = await createBot(config, bot);
  running.api.config.use(async (next, method, payload, signal) => {
    if (method !== "sendMessage") return next(method, payload, signal);
    const notice = payload as (typeof notices)[number];
    notices.push(notice);
    if (notice.message_thread_id === 4) throw new Error("receipt delivery failed");
    // The production pacer is exercised separately in forum-telegram.ts.
    return {ok: true, result: true} as any;
  });
  const quietMedia = message(99, "quiet");
  quietMedia.message.photo = [{file_id: "should-not-download", width: 1, height: 1}];
  await running.handleUpdate(quietMedia);
  await running.handleUpdate(message(99, "/stop", 17, true));
  await running.handleUpdate(message(2, "unauthorized", 99));
  assert.deepEqual(calls, ["getMe"]);
  assert.deepEqual(stopped, []);
  const requests = [1, 2, 3, 4, 5, 1].map(n => message(n, String(n)));
  for (const request of requests) await running.handleUpdate(request);
  await setImmediate();
  assert.deepEqual(starts.map(s => s.text), ["1", "2"]);
  assert.deepEqual(notices.map(n => [n.message_thread_id, n.reply_parameters?.message_id]),
    [[3, requests[2].message.message_id], [4, requests[3].message.message_id],
      [5, requests[4].message.message_id], [undefined, requests[5].message.message_id]]);
  assert.match(notices[0].text, /свободного слота/);
  assert.match(notices[3].text, /предыдущего запроса/);
  await running.handleUpdate(message(3, "/status", 17, true));
  await setImmediate();
  assert.match(notices.at(-1)!.text, /задача ожидает запуска.*В очереди — 1.*свободного слота/s);
  assert.equal(starts[0].topic, undefined);
  assert.equal(starts[1].topic, 2);
  assert.equal(starts[0].bridge.sessionId, "existing");
  assert.equal(starts[1].bridge.sessionId, undefined);
  await running.handleUpdate(message(2, "/stop", 17, true));
  await setImmediate();
  assert.deepEqual(stopped, [starts[1].bridge]);
  starts[0].finish();
  await setImmediate();
  assert.deepEqual(starts.map(s => s.text), ["1", "2", "3"]);
  await running.handleUpdate(message(1, "/status", 17, true));
  await setImmediate();
  assert.match(notices.at(-1)!.text, /доставляю ответ.*В очереди — 1/s);
  starts[2].finish();
  await setImmediate();
  starts[3].finish();
  await setImmediate();
  starts[4].finish();
  await setImmediate();
  assert.deepEqual(starts.map(s => s.text), ["1", "2", "3", "4", "5"]);
  starts[0].delivered();
  await setImmediate();
  assert.equal(starts[5].bridge, starts[0].bridge);
  assert.equal(starts[5].text, "1");
  assert.equal(new Set(starts.map(s => s.bridge)).size, 5);

  const queue = new ForumQueue(2);
  const workspace = barrier();
  const order: number[] = [];
  assert.deepEqual(queue.submit("a", "checkout", async () => { order.push(1); await workspace.until; }),
    { status: "started" });
  assert.deepEqual(queue.submit("b", "checkout", async () => { order.push(2); }),
    { status: "queued", reason: "checkout" });
  assert.deepEqual(queue.status("b"), { phase: undefined, waiting: 1, reason: "checkout" });
  queue.submit("c", "different", async () => { order.push(3); });
  await setImmediate();
  assert.deepEqual(order, [1, 3]);
  workspace.release();
  await setImmediate();
  assert.deepEqual(order, [1, 3, 2]);
  const bounded = new ForumQueue(1, 1);
  const blocked = barrier();
  bounded.submit("a", "a", async () => { await blocked.until; });
  assert.deepEqual(bounded.submit("b", "b", async () => {}), { status: "queued", reason: "capacity" });
  assert.deepEqual(bounded.submit("c", "c", async () => {}), { status: "full" });
  blocked.release();
  console.log("Five forum topics, quiet media, scoped stop, FIFO, checkout lock and early slot release passed");
} finally {
  for (const job of starts) { job.finish(); job.delivered(); }
  await setImmediate();
  CodexBridge.prototype.sendMessage = sendMessage;
  CodexBridge.prototype.stop = stop;
  await rm(tmp, {recursive: true, force: true});
}
