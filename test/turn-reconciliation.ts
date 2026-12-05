import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const work = mkdtempSync(join(tmpdir(), "vibe-reconcile-"));
process.env.VIBEIDE_STATE_DIR = work;
const { CodexBridge } = await import("../app/src/codex/bridge.js");
const { Streamer } = await import("../app/src/streamer.js");
const edits: string[] = [];
const api = { async editMessageText(_c: number, _m: number, text: string) { edits.push(text); return true; } } as any;
const bridge: any = new CodexBridge(api);
bridge.sessionId = "thread";
bridge.currentTurnId = "turn";
bridge.currentStreamer = new Streamer(api, 1, 10);
bridge.appendChain = Promise.resolve();
let finished = false;
bridge.finishTurn = () => { finished = true; bridge.finishTurn = null; };
bridge.server = { async request() { return { thread: { turns: [{ id: "turn", status: "completed", items: [
  { id: "comment", type: "agentMessage", phase: "commentary", text: "Начало. " },
  { id: "final", type: "agentMessage", phase: "final_answer", text: "Готовый результат." },
] }] } }; } };
try {
  bridge.handleNotification({method: "item/completed", params: {threadId: "thread", item: {
    id: "comment", type: "agentMessage", text: "Начало. "
  }}});
  await bridge.reconcileTurn();
  assert(finished);
  await bridge.appendChain;
  await bridge.currentStreamer.finalize();
  assert.equal(edits.at(-1), "Начало. Готовый результат.");
  assert(!edits.at(-1)!.includes("in progress"));
  console.log("Lost final item and completion recovered without duplicate commentary");
} finally { rmSync(work, {recursive:true, force:true}); }
