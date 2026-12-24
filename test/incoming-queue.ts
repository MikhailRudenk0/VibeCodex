import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CodexBridge } from "../app/src/codex/bridge.js";

const work = await mkdtemp(join(tmpdir(), "vibe-incoming-queue-"));
process.env.VIBEIDE_STATE_DIR = work;
process.env.TMPDIR = work;
let messageId = 0;
const api: any = {
  async sendMessage() { return { message_id: ++messageId }; },
  async editMessageText() { return true; },
};
const bridge: any = new CodexBridge(api, work);
const photo = { data: Buffer.from("photo bytes").toString("base64"), mediaType: "image/jpeg" };
const turns: { text: string; chatId: number; topic: number; image?: string }[] = [];
const events: string[] = [];
let imagePath: string | undefined;
let notifyStarted!: () => void, releaseFirst!: () => void;
const started = new Promise<void>(resolve => { notifyStarted = resolve; });
const gate = new Promise<void>(resolve => { releaseFirst = resolve; });

bridge.server = {
  generation: 1,
  async start() {},
  close() {},
  async request(method: string, params: any) {
    if (method === "thread/start" || method === "thread/read") {
      return { thread: { id: "thread", cwd: work, turns: [] } };
    }
    assert.equal(method, "turn/start");
    const id = String(turns.length + 1);
    const { chatId, messageThreadId: topic } = bridge.activeDelivery;
    const text = params.input.find((part: any) => part.type === "text")?.text;
    const path = params.input.find((part: any) => part.type === "localImage")?.path;
    if (path) imagePath = path;
    turns.push({ text, chatId, topic, image: path && readFileSync(path, "base64") });
    events.push("start " + id);
    if (id === "1") {
      notifyStarted();
      await gate;
    }
    setImmediate(() => {
      events.push("end " + id);
      bridge.handleNotification({
        method: "turn/completed",
        params: { threadId: params.threadId, turn: { id, status: "completed" } },
      });
    });
    return { turn: { id } };
  },
};

const deadline = setTimeout(() => {
  console.error("Incoming queue did not drain", events);
  process.exit(1);
}, 10_000);
try {
  const active = bridge.sendMessage(123, "Первый ход", undefined, 7);
  await started;
  await bridge.sendMessage(123, "Фото с подписью", [photo], 8);
  await bridge.sendMessage(123, "/tmp/one.pdf", undefined, 9);
  await bridge.sendMessage(123, "/tmp/two.pdf", undefined, 10);
  await bridge.sendMessage(123, "газ", undefined, 11);
  assert.deepEqual(events, ["start 1"], "nothing overtakes the active turn");
  releaseFirst();
  await active;
  while (bridge.busy) await delay(1);

  assert.deepEqual(turns, [
    { text: "Первый ход", chatId: 123, topic: 7, image: undefined },
    { text: "Фото с подписью", chatId: 123, topic: 8, image: photo.data },
    { text: "/tmp/one.pdf", chatId: 123, topic: 9, image: undefined },
    { text: "/tmp/two.pdf", chatId: 123, topic: 10, image: undefined },
    { text: "газ", chatId: 123, topic: 11, image: undefined },
  ]);
  assert.deepEqual(events, [1, 2, 3, 4, 5].flatMap(id => ["start " + id, "end " + id]));
  assert(imagePath && !existsSync(imagePath), "temporary photo removed after processing");
  assert.equal(bridge.activeDelivery, null);
  console.log("PASS: photo, two document paths and final text retained in order with their topics");
} finally {
  clearTimeout(deadline);
  bridge.close();
  await rm(work, { recursive: true, force: true });
}
