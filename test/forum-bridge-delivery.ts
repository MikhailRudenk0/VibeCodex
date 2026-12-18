import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexBridge } from "../app/src/codex/bridge.js";
import { Streamer } from "../app/src/streamer.js";
import { setInstanceId, stateFile } from "../app/src/state.js";

const state = await mkdtemp(join(tmpdir(), "vibe-forum-bridge-"));
process.env.VIBEIDE_STATE_DIR = state;
setInstanceId("forum-test");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const chatId = -100123;
const topicId = 78;
const acknowledgment = deferred<{ message_id: number }>();
const sends: Array<{ text: string; threadId?: number }> = [];
const edits: string[] = [];
const api = {
  async sendMessage(chat: number, text: string, options?: { message_thread_id?: number }) {
    assert.equal(chat, chatId);
    sends.push({ text, threadId: options?.message_thread_id });
    if (sends.length === 1) return acknowledgment.promise;
    return { message_id: 100 + sends.length };
  },
  async editMessageText(chat: number, messageId: number, text: string) {
    assert.equal(chat, chatId);
    assert.equal(messageId, 101);
    edits.push(text);
    return true;
  },
} as any;

const project = process.cwd();
const scope = `forum-${chatId}-${topicId}`;
const bridge = new CodexBridge(api, project, { stateScope: scope });
const legacy = new CodexBridge(api, project);
const neighboring = new CodexBridge(api, project, { stateScope: `forum-${chatId}-79` });

try {
  legacy.sessionId = "legacy";
  neighboring.sessionId = "neighboring";
  bridge.sessionId = "work";
  await Promise.all([legacy.saveState(), bridge.saveState(), neighboring.saveState()]);
  assert.equal((await CodexBridge.loadState())?.sessionId, "legacy");
  assert.equal((await CodexBridge.loadState(scope))?.sessionId, "work");
  assert.equal((await CodexBridge.loadState(`forum-${chatId}-79`))?.sessionId, "neighboring");
  await assert.rejects(CodexBridge.loadState("../other-state"), /Invalid Codex state scope/);

  const turnStarted = deferred<void>();
  const interruptSent = deferred<void>();
  const agentFinished = deferred<void>();
  const snapshot = deferred<object>();
  const readingSnapshot = deferred<void>();
  const internals = bridge as any;
  let closedServers = 0;
  internals.ensureThread = async () => {};
  internals.server = {
    close() { closedServers++; },
    async request(method: string) {
      if (method === "turn/start") {
        turnStarted.resolve();
        return { turn: { id: "turn" } };
      }
      if (method === "turn/interrupt") {
        interruptSent.resolve();
        return {};
      }
      if (method === "model/list") return { data: [] };
      assert.equal(method, "thread/read");
      readingSnapshot.resolve();
      return snapshot.promise;
    },
  };
  let released = 0;
  const delivery = bridge.sendMessage(chatId, "task", undefined, topicId, () => {
    released++;
    agentFinished.resolve();
  });
  await turnStarted.promise;
  internals.handleNotification({ method: "turn/started", params: { threadId: "work", turnId: "turn" } });
  internals.handleNotification({ method: "item/agentMessage/delta", params: {
    threadId: "work", itemId: "item", delta: "Ответ",
  } });
  assert.equal(sends[0]?.threadId, topicId);
  assert.equal(released, 0);

  const stopping = bridge.stop();
  await interruptSent.promise;
  await stopping;
  assert.equal(released, 0, "Interrupt acknowledgement is not terminal Codex completion");
  internals.handleNotification({ method: "turn/completed", params: {
    threadId: "work", turn: { id: "turn", status: "interrupted" },
  } });
  await readingSnapshot.promise;
  snapshot.resolve({ thread: { turns: [] } });
  await agentFinished.promise;
  assert.equal(closedServers, 1, "The topic's idle server is gone before a slot is reused");
  assert(bridge.busy, "The topic stays occupied until its delivery finishes");
  assert.equal(edits.length, 0, "Telegram acknowledgment and edits are still pending");
  acknowledgment.resolve({ message_id: 101 });
  await delivery;
  assert.equal(released, 1);
  assert.equal(bridge.busy, false);
  assert.match(edits[0], /Ответ.*Остановлено/s);

  const beforeModelPicker = closedServers;
  await bridge.getSupportedModels();
  assert.equal(closedServers, beforeModelPicker + 1, "The model picker leaves no idle server");

  const output = new Streamer(api, chatId, 101, { messageThreadId: topicId, forumMode: true });
  await output.append("Сохранённый фрагмент");
  const pending = JSON.parse(await readFile(join(stateFile("pending-delivery"), `${chatId}-101.json`), "utf-8"));
  assert.equal(pending.text, "Сохранённый фрагмент");
  await output.finalize();

  const begin = sends.length;
  const streamer = new Streamer(api, chatId, undefined, { messageThreadId: topicId, forumMode: true });
  const longAnswer = "а".repeat(9000);
  await streamer.append(longAnswer);
  assert.equal(sends.length, begin);
  await streamer.finalize();
  const chunks = sends.slice(begin);
  assert.equal(chunks.length, 3);
  assert(chunks.every(chunk => chunk.threadId === topicId));
  assert.equal(chunks.map(chunk => chunk.text).join(""), longAnswer);
  for (const error of [new Error("unknown delivery"),
    { error_code: 429, parameters: { retry_after: 90 } }]) {
    let attempts = 0;
    const failing = { async sendMessage() { attempts++; throw error; } } as any;
    const missing = new Streamer(failing, chatId, undefined, { messageThreadId: topicId, forumMode: true });
    await missing.append("Ответ");
    await missing.finalize();
    assert.equal(attempts, 1, "The caller does not repeat a new send with an unknown result or exhausted group retries");
  }

  const previewStarted = deferred<void>();
  const previewDelivery = deferred<true>();
  const progressWrites: Array<{ id: number; text: string; markdown: boolean }> = [];
  const progressApi = {
    async sendMessage() { assert.fail("Progress must reuse the acknowledgment"); },
    async editMessageText(_chat: number, id: number, text: string, options?: { parse_mode?: string }) {
      const markdown = options?.parse_mode === "Markdown";
      progressWrites.push({ id, text, markdown });
      if (markdown) return true;
      previewStarted.resolve();
      return previewDelivery.promise;
    },
  } as any;
  const live = new Streamer(progressApi, chatId, undefined, { messageThreadId: topicId, forumMode: true });
  await live.append("Проверяю журнал. ");
  assert.equal(progressWrites.length, 0);
  live.useAcknowledgment(109);
  await previewStarted.promise;
  assert.match(progressWrites[0].text, /^Проверяю журнал.*in progress/s);
  for (const fragment of ["Нашёл причину. ", "Готово."]) await live.append(fragment);
  const finishLive = live.finalize();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(progressWrites.length, 1, "The final edit waits for the in-flight preview");
  previewDelivery.resolve(true);
  await finishLive;
  assert.deepEqual(progressWrites.slice(1), [{ id: 109, text: "Проверяю журнал. Нашёл причину. Готово.", markdown: true }]);

  const stopApi = {
    async sendMessage() { return { message_id: 501 }; },
    async editMessageText() { return true; },
  } as any;
  for (const stage of ["ensureThread", "turn/start"]) {
    const stopped = new CodexBridge(stopApi, project, { stateScope: scope });
    const fake = stopped as any;
    stopped.sessionId = "work";
    const entered = deferred<void>();
    const resume = deferred<void>();
    const interrupted = deferred<void>();
    let turns = 0;
    let interrupts = 0;
    let releases = 0;
    fake.ensureThread = async () => {
      if (stage === "ensureThread") {
        entered.resolve();
        await resume.promise;
      }
    };
    fake.server = {
      close() {},
      async request(method: string) {
        if (method === "turn/start") {
          turns++;
          entered.resolve();
          await resume.promise;
          return { turn: { id: "turn" } };
        }
        if (method === "turn/interrupt") {
          interrupts++;
          interrupted.resolve();
          return {};
        }
        assert.equal(method, "thread/read");
        return { thread: { turns: [] } };
      },
    };
    const run = stopped.sendMessage(chatId, "cancel me", undefined, topicId, () => { releases++; });
    await entered.promise;
    assert.equal(await stopped.stop(), true, stage);
    assert.equal(releases, 0);
    if (stage === "turn/start") {
      // The notification can reveal the id before the turn/start RPC replies.
      fake.handleNotification({ method: "turn/started", params: {
        threadId: "work", turnId: "turn",
      } });
      await interrupted.promise;
      assert.equal(releases, 0);
      fake.handleNotification({ method: "turn/completed", params: {
        threadId: "work", turn: { id: "turn", status: "interrupted" },
      } });
    }
    resume.resolve();
    await run;
    assert.equal(releases, 1);
    const expected = stage === "ensureThread" ? 0 : 1;
    assert.equal(turns, expected);
    assert.equal(interrupts, expected);
    stopped.close();
  }
  console.log("Scoped state, terminal-turn slot release and Telegram topic routing passed.");
} finally {
  bridge.close();
  legacy.close();
  neighboring.close();
  await rm(state, { recursive: true, force: true });
}
