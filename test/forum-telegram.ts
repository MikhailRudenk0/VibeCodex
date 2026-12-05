import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Api, InputFile, type Transformer } from "grammy";
import { installForumTelegramLimiter } from "../app/src/forum-telegram.js";

const forum = -100123;
const timing = { writeGapMs: 12, messageGapMs: 100, retryBufferMs: 60 };
const state = mkdtempSync(join(tmpdir(), "forum-telegram-"));
process.env.VIBEIDE_STATE_DIR = state;

const success = { ok: true, result: { message_id: 1 } } as const;
const flood = {
  ok: false,
  error_code: 429,
  description: "Too Many Requests",
  parameters: { retry_after: 0 },
} as const;

function fakeApi(response: (method: string, payload: any) => unknown | Promise<unknown>) {
  const api = new Api("fake");
  api.config.use((async (_prev, method, payload) => response(method, payload)) as Transformer);
  return api;
}

async function pacingAcrossContexts() {
  const seen: { key: string; at: number; topic?: number }[] = [];
  const api = fakeApi((method, payload) => {
    seen.push({ key: payload.text ?? method, at: performance.now(), topic: payload.message_thread_id });
    return success;
  });
  installForumTelegramLimiter(api, forum, timing);
  const ctxApi = new Api("fake");
  ctxApi.config.use(...api.config.installedTransformers());

  await Promise.all([
    api.sendMessage(forum, "topic 1", { message_thread_id: 1 }),
    api.sendDocument(forum, new InputFile(Buffer.from("data")), { message_thread_id: 2 }),
    ctxApi.editMessageText(forum, 1, "final edit"),
    ctxApi.sendMessage(777, "other chat", { message_thread_id: 1 }),
  ]);
  const forumWrites = seen.filter(row => row.key !== "other chat");
  assert.deepEqual(forumWrites.map(row => row.key), ["topic 1", "final edit", "sendDocument"]);
  assert.equal(forumWrites[0].topic, undefined, "General uses no Telegram topic ID");
  assert.equal(forumWrites[2].topic, 2);
  assert.equal(seen.find(row => row.key === "other chat")?.topic, 1, "unrelated chats keep their payload");
  assert(forumWrites[1].at - forumWrites[0].at >= timing.writeGapMs - 1);
  assert(forumWrites[2].at - forumWrites[0].at >= timing.messageGapMs - 1);
  assert(seen.findIndex(row => row.key === "other chat") < seen.findIndex(row => row.key === "final edit"));
}

async function sharedFloodCooldown() {
  const seen: number[] = [];
  const api = fakeApi(() => {
    seen.push(performance.now());
    return seen.length === 1 ? flood : success;
  });
  installForumTelegramLimiter(api, forum, timing);
  await Promise.all([api.sendMessage(forum, "first"), api.editMessageText(forum, 1, "second")]);
  assert.equal(seen.length, 3, "the definite 429 is retried once");
  assert(seen[1] - seen[0] >= timing.retryBufferMs - 1, "a different topic waits for the shared cooldown");
}

async function abortAndUncertainDelivery() {
  let releaseUpload!: () => void;
  const uploadPending = new Promise<void>(resolve => { releaseUpload = resolve; });
  let uploadAttempts = 0;
  let incoming = 0;
  const api = fakeApi(async method => {
    if (method === "sendDocument") {
      uploadAttempts++;
      await uploadPending;
      throw new Error("transport failure");
    }
    incoming++;
    return success;
  });
  installForumTelegramLimiter(api, forum, timing);
  const first = api.sendDocument(forum, new InputFile(Buffer.from("first")));
  const failedUpload = assert.rejects(first, /transport failure/);
  const controller = new AbortController();
  const second = api.sendDocument(forum, new InputFile(Buffer.from("second")), {},
    controller.signal as unknown as Parameters<Api["sendDocument"]>[3]);
  const abortedUpload = assert.rejects(second, { name: "AbortError" });
  controller.abort();
  await abortedUpload;

  await api.editMessageText(forum, 1, "final text");
  assert.equal(incoming, 1, "an in-flight upload does not block unrelated edits");
  releaseUpload();
  await failedUpload;
  assert.equal(uploadAttempts, 1, "neither an aborted queued upload nor an uncertain delivery is sent again");
}

try {
  await pacingAcrossContexts();
  await sharedFloodCooldown();
  await abortAndUncertainDelivery();
  console.log("forum Telegram pacing, shared retry cooldown and cancellation passed");
} finally {
  rmSync(state, { recursive: true, force: true });
}
