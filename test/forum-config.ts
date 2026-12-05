import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../app/src/config.js";

const tmp = await mkdtemp(join(tmpdir(), "vibe-forum-config-"));
const root = join(tmp, "scope");
await mkdir(root);
process.env.VIBECODEX_CONFIG = join(tmp, "config.json");
const base = {
  bot: { token: "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", allowedUserIds: [17] },
  provider: "codex",
  projectPath: root,
  allowedProjectRoot: root,
};
const read = async (overrides: object) => {
  await writeFile(process.env.VIBECODEX_CONFIG!, JSON.stringify({
    instances: {demo: {...base, ...overrides}},
  }));
  return loadConfig("demo");
};
try {
  assert.equal((await read({})).forum, undefined);
  const forum = {chatId: -1001234567890, topics: {1: {resumeLegacy: true}, 17: {}}};
  const parsed = (await read({forum})).forum!;
  assert.equal(parsed.maxConcurrent, 2);
  assert.deepEqual([...parsed.topics.keys()], [1, 17]);
  assert.equal(parsed.topics.get(1)?.projectPath, root);
  await assert.rejects(read({forum, provider: "claude"}), /Codex/);
  await assert.rejects(read({forum: {...forum, chatId: 5}}), /chatId/);
  await assert.rejects(read({forum: {...forum, maxConcurrent: 0}}), /maxConcurrent/);
  await assert.rejects(read({forum: {...forum, topics: {"01": {}}}}), /forum.topics/);
  await assert.rejects(read({forum: {...forum, topics: {1: {projectPath: tmp}}}}));
  await assert.rejects(read({forum: {...forum, topics: {1: {resumeLegacy: true}, 2: {resumeLegacy: true}}}}), /одну тему/);
  console.log("Forum settings are opt-in and validate provider, route, scope, limit and migration");
} finally {
  await rm(tmp, {recursive: true, force: true});
}
