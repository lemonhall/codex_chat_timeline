import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const fixturesDir = path.join(__dirname, 'fixtures');
process.env.CODEX_SESSIONS_DIR = fixturesDir;

const mod = await import('../server.mjs');

const samplePath = path.join(fixturesDir, '2026', '02', '01', 'sample.jsonl');

test('parseSessionMetaAndTitle picks non-harness user title', async () => {
  const info = await mod.parseSessionMetaAndTitle(samplePath);
  assert.equal(info.meta.id, '00000000-0000-0000-0000-000000000000');
  assert.equal(info.relPath, path.join('2026', '02', '01', 'sample.jsonl'));
  assert.equal(info.title, 'Build a timeline UI for codex sessions');
  assert.ok(info.startTime);
});

test('parseSessionDetail returns messages + tool events', async () => {
  const detail = await mod.parseSessionDetail(samplePath);
  assert.equal(detail.id, '00000000-0000-0000-0000-000000000000');
  assert.equal(detail.counts.messages, 3);
  assert.equal(detail.counts.tool_calls, 1);
  assert.equal(detail.counts.tool_outputs, 1);
  assert.ok(Array.isArray(detail.items));
  assert.equal(detail.items.length, 5);
  assert.equal(detail.items[0].kind, 'message');
  assert.equal(detail.items[3].kind, 'tool_call');
  assert.equal(detail.items[4].kind, 'tool_output');
});

test('loadSessionsIndex indexes fixture sessions directory', async () => {
  const idx = await mod.loadSessionsIndex();
  assert.ok(idx.sessions.length >= 1);
  const s = idx.sessions.find((x) => x.id === '00000000-0000-0000-0000-000000000000');
  assert.ok(s);
  assert.equal(s.title, 'Build a timeline UI for codex sessions');
});
