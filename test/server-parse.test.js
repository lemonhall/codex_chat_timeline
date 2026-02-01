import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const fixturesDir = path.join(__dirname, 'fixtures');
const tmpDir = path.join(__dirname, 'tmp');
process.env.TZ = 'UTC';
process.env.CODEX_SESSIONS_DIR = fixturesDir;
process.env.CODEX_TOPICS_FILE = path.join(tmpDir, 'topics.json');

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
    mod.normalizeOpenAIBaseUrl('https://example.com/codex/v1/responses'),
    'https://example.com/codex'
  );
  assert.equal(mod.normalizeOpenAIBaseUrl('https://example.com/codex/responses'), 'https://example.com/codex');
  assert.equal(
    mod.getResponsesPreviewURL({ baseUrl: 'https://example.com/codex/v1/' }),
    'https://example.com/codex/v1/responses'
  );
});

function startMockGateway() {
  let calls = 0;
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses') {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }

    calls += 1;

    let body = '';
    for await (const chunk of req) body += chunk;
    let parsed;
    try {
      parsed = JSON.parse(body || '{}');
    } catch {
      parsed = {};
    }

    // We always stream SSE to mimic gateways like right.codes.
    const wantsOk = JSON.stringify(parsed).includes('Reply with exactly: ok');
    const outText = wantsOk ? 'ok' : '[]';

    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache'
    });

    const respObj = {
      id: `resp_test_${calls}`,
      object: 'response',
      output_text: outText,
      output: []
    };

    res.write(`event: response.created\n`);
    res.write(`data: ${JSON.stringify({ type: 'response.created', response: respObj })}\n\n`);
    res.write(`event: response.output_text.delta\n`);
    res.write(
      `data: ${JSON.stringify({
        type: 'response.output_text.delta',
        delta: outText,
        output_index: 0,
        content_index: 0
      })}\n\n`
    );
    res.write(`event: response.completed\n`);
    res.write(`data: ${JSON.stringify({ type: 'response.completed', response: respObj })}\n\n`);
    res.end();
  });

  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Unexpected server address'));
        return;
      }
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        server,
        getCalls: () => calls
      });
    });
  });
}

test('responsesCreateTextStream consumes SSE via OpenAI SDK', async () => {
  const gw = await startMockGateway();
  try {
    // Use the real OpenAI SDK against our local mock.
    const OpenAI = (await import('openai')).default;
    const client = new OpenAI({
      apiKey: 'sk-test',
      baseURL: `${gw.baseUrl}/v1`,
      timeout: 5_000,
      maxRetries: 0
    });

    const r = await mod.responsesCreateTextStream(client, {
      model: 'gpt-5.2',
      input: [{ role: 'user', content: 'Reply with exactly: ok' }],
      max_output_tokens: 16,
      temperature: 0
    });

    assert.equal(String(r.text).trim(), 'ok');
    assert.ok(gw.getCalls() >= 1);
  } finally {
    gw.server.close();
  }
});

test('buildTopicsIndexOpenAI writes index and skips unchanged files', async () => {
  await fs.mkdir(tmpDir, { recursive: true });
  await fs.rm(process.env.CODEX_TOPICS_FILE, { force: true });

  const gw = await startMockGateway();
  const prev = {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    OPENAI_API_KEYS: process.env.OPENAI_API_KEYS,
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
    OPENAI_MODEL: process.env.OPENAI_MODEL,
    OPENAI_TIMEOUT_MS: process.env.OPENAI_TIMEOUT_MS
  };

  try {
    process.env.OPENAI_API_KEY = 'sk-test';
    process.env.OPENAI_API_KEYS = '';
    process.env.OPENAI_BASE_URL = gw.baseUrl;
    process.env.OPENAI_MODEL = 'gpt-5.2';
    process.env.OPENAI_TIMEOUT_MS = '5000';

    const out1 = await mod.buildTopicsIndexOpenAI({ force: true });
    assert.equal(out1.version, 2);
    assert.equal(out1.backend, 'openai');
    assert.equal(out1.model, 'gpt-5.2');
    assert.equal(out1.counts.sessions, 2);
    assert.equal(out1.counts.processedFiles, 2);
    assert.equal(out1.counts.skippedFiles, 0);
    assert.equal(gw.getCalls(), 2);

    const out2 = await mod.buildTopicsIndexOpenAI({ force: false });
    assert.equal(out2.counts.processedFiles, 0);
    assert.equal(out2.counts.skippedFiles, 2);
    assert.equal(gw.getCalls(), 2);
  } finally {
    gw.server.close();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
