import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setInstanceId, stateFile } from "../app/src/state.js";
import { rememberDelivery, recoverDeliveries } from "../app/src/delivery.js";
import { Streamer } from "../app/src/streamer.js";
const work = mkdtempSync(join(tmpdir(), "vibe-delivery-"));
process.env.VIBEIDE_STATE_DIR = work;
setInstanceId("test");
const applied: string[] = [];
const api = { async editMessageText(_chat: number, _id: number, text: string) {
  applied.push(text); return true;
} } as any;
try {
  rememberDelivery(1, 10, "Частичный ответ");
  await recoverDeliveries(api);
  assert.match(applied.at(-1)!, /Частичный ответ/);
  assert.match(applied.at(-1)!, /прервана/);
  assert(!applied.at(-1)!.includes("in progress"));
  assert.equal(readdirSync(stateFile("pending-delivery")).filter(f => f.endsWith(".json")).length, 0);
  applied.length = 0;
  const streamer = new Streamer(api, 1, 11);
  await streamer.append("Готово");
  await streamer.finalize();
  assert.equal(applied.length, 1);
  const failing = { async editMessageText() { throw { error_code: 500, name: "HttpError" }; } } as any;
  const broken = new Streamer(failing, 1, 12);
  await broken.append("Ответ, который не дошёл");
  await broken.finalize();
  assert.equal(readdirSync(stateFile("pending-delivery")).filter(f => f.endsWith(".json")).length, 1);
  await recoverDeliveries(api);
  assert.match(applied.at(-1)!, /Ответ, который не дошёл/);
  console.log("Delivery recovery checks passed");
} finally { rmSync(work, { recursive: true, force: true }); }
