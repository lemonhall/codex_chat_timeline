import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const fixturesDir = path.join(__dirname, 'fixtures');
process.env.TZ = 'UTC';
process.env.CODEX_SESSIONS_DIR = fixturesDir;

const mod = await import('../server.mjs');

const samplePath = path.join(fixturesDir, '2026', '02', '01', 'sample.jsonl');
const multiPath = path.join(fixturesDir, '2026', '02', '01', 'multi-topic-cross-day.jsonl');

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

test('segmentSessionItemsIntoTopics splits by non-harness user prompts', async () => {
  const detail = await mod.parseSessionDetail(multiPath);
  const segments = mod.segmentSessionItemsIntoTopics(detail.items);
  assert.equal(segments.length, 2);
  assert.equal(segments[0].title, 'Topic One: parse sessions');
  assert.equal(segments[0].startItemIndex, 1);
  assert.equal(segments[1].title, 'Topic Two: date -> topics UI');
  assert.equal(segments[1].startItemIndex, 6);
});

test('splitTopicSegmentByLocalDate splits across midnight', async () => {
  const detail = await mod.parseSessionDetail(multiPath);
  const segments = mod.segmentSessionItemsIntoTopics(detail.items);
  const parts = mod.splitTopicSegmentByLocalDate(detail.items, segments[0]);
  assert.equal(parts.length, 2);
  assert.equal(parts[0].date, '2026-02-01');
  assert.equal(parts[0].startItemIndex, 1);
  assert.equal(parts[0].endItemIndex, 4);
  assert.equal(parts[1].date, '2026-02-02');
  assert.equal(parts[1].startItemIndex, 5);
  assert.equal(parts[1].endItemIndex, 5);
});

test('loadSessionsIndex indexes fixture sessions directory', async () => {
  const idx = await mod.loadSessionsIndex();
  assert.ok(idx.sessions.length >= 2);
  const s = idx.sessions.find((x) => x.id === '00000000-0000-0000-0000-000000000000');
  assert.ok(s);
  assert.equal(s.title, 'Build a timeline UI for codex sessions');
});

test('computeTopicsIndexHeuristic groups topics by local date', async () => {
  const idx = await mod.computeTopicsIndexHeuristic();
  const dates = (idx.days || []).map((d) => d.date);
  assert.deepEqual(dates, ['2026-02-01', '2026-02-02']);
  const topicsByDate = Object.fromEntries((idx.days || []).map((d) => [d.date, d.topics.length]));
  assert.equal(topicsByDate['2026-02-01'], 2);
  assert.equal(topicsByDate['2026-02-02'], 2);
});

test('normalizeOpenAIBaseUrl removes trailing /v1 and slashes', () => {
  assert.equal(mod.normalizeOpenAIBaseUrl('https://example.com/codex/'), 'https://example.com/codex');
  assert.equal(mod.normalizeOpenAIBaseUrl('https://example.com/codex/v1'), 'https://example.com/codex');
  assert.equal(mod.normalizeOpenAIBaseUrl('https://example.com/codex/v1/'), 'https://example.com/codex');
  assert.equal(
    mod.getResponsesPreviewURL({ baseUrl: 'https://example.com/codex/v1/' }),
    'https://example.com/codex/v1/responses'
  );
});
