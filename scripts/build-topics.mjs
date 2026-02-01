import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

import {
  DATA_DIR,
  TOPICS_FILE,
  SESSIONS_DIR,
  loadSessionsIndex,
  parseSessionDetail,
  segmentSessionItemsIntoTopics,
  splitTopicSegmentByLocalDate,
  stripForTitle,
  looksLikeHarnessOrMetaText
} from '../server.mjs';

function sha1Hex(s) {
  return crypto.createHash('sha1').update(String(s)).digest('hex');
}

function segmentKeyFor(sessionId, seg) {
  return sha1Hex(`${sessionId}:${seg.startItemIndex}:${seg.endItemIndex}`).slice(0, 16);
}

function topicIdFor(sessionId, date, startItemIndex, endItemIndex) {
  return sha1Hex(`${sessionId}:${date}:${startItemIndex}:${endItemIndex}`).slice(0, 16);
}

function compactSegmentText(items, seg, maxChars = 5000) {
  const lines = [];
  for (let i = seg.startItemIndex; i <= seg.endItemIndex; i += 1) {
    const it = items[i];
    if (!it) continue;

    if (it.kind === 'message') {
      const role = it.role || 'unknown';
      if (role === 'user' && looksLikeHarnessOrMetaText(it.text)) continue;
      const body = String(it.text || '').trim();
      if (!body) continue;
      lines.push(`[${role}] ${body}`);
      continue;
    }

    if (it.kind === 'tool_call') {
      lines.push(`[tool_call] ${it.name || 'unknown'}`);
      continue;
    }
  }

  const raw = lines.join('\n');
  if (raw.length <= maxChars) return raw;
  return raw.slice(0, maxChars) + '\n…(truncated)';
}

async function readJsonIfExists(absPath) {
  try {
    const raw = await fs.readFile(absPath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function writeJson(absPath, obj) {
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  await fs.writeFile(absPath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

async function detectOllama() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 600);
    const res = await fetch('http://127.0.0.1:11434/api/tags', { signal: ctrl.signal });
    clearTimeout(t);
    return res.ok;
  } catch {
    return false;
  }
}

function extractJsonObject(text) {
  const s = String(text || '');
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first === -1 || last === -1 || last <= first) return null;
  try {
    return JSON.parse(s.slice(first, last + 1));
  } catch {
    return null;
  }
}

async function ollamaSummarize({ model, segmentText }) {
  const prompt =
    'You are classifying a chat segment from a coding assistant.\n' +
    'Return STRICT JSON with keys: title, summary, tags.\n' +
    '- title: short Chinese topic title (<= 12 chars)\n' +
    '- summary: one sentence Chinese summary\n' +
    '- tags: 2-5 short tags (Chinese or English)\n\n' +
    'Segment:\n' +
    segmentText;

  const body = {
    model,
    prompt,
    stream: false
  };

  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 60_000);
  const res = await fetch('http://127.0.0.1:11434/api/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: ctrl.signal
  });
  clearTimeout(t);

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`ollama generate failed: ${res.status} ${res.statusText} ${text}`);
  }
  const json = await res.json();
  const obj = extractJsonObject(json?.response);
  if (!obj) throw new Error('ollama response not JSON');

  return {
    title: typeof obj.title === 'string' ? obj.title : null,
    summary: typeof obj.summary === 'string' ? obj.summary : null,
    tags: Array.isArray(obj.tags) ? obj.tags.filter((x) => typeof x === 'string') : []
  };
}

async function main() {
  const requestedBackend = (process.env.TOPIC_AI || 'auto').toLowerCase();
  const model = process.env.TOPIC_MODEL || 'qwen2.5:7b';

  let backend = 'heuristic';
  if (requestedBackend === 'ollama') backend = 'ollama';
  if (requestedBackend === 'none') backend = 'heuristic';
  if (requestedBackend === 'auto') {
    backend = (await detectOllama()) ? 'ollama' : 'heuristic';
  }

  const cachePath = path.join(DATA_DIR, 'topic-ai-cache.json');
  const aiCache = (await readJsonIfExists(cachePath)) || {};

  const { sessions } = await loadSessionsIndex();
  const dayMap = new Map();
  let topicCount = 0;

  for (const s of sessions) {
    if (!s?.relPath) continue;
    const absPath = path.join(SESSIONS_DIR, s.relPath);

    let detail;
    try {
      detail = await parseSessionDetail(absPath);
    } catch {
      continue;
    }

    const segments = segmentSessionItemsIntoTopics(detail.items);
    for (const seg of segments) {
      const segKey = segmentKeyFor(s.id, seg);

      if (backend === 'ollama' && !aiCache[segKey]) {
        const segmentText = compactSegmentText(detail.items, seg);
        try {
          aiCache[segKey] = await ollamaSummarize({ model, segmentText });
        } catch {
          // If Ollama fails mid-run, fall back silently for this segment.
          aiCache[segKey] = { title: null, summary: null, tags: [] };
        }
      }

      const ai = aiCache[segKey] || null;
      const parts = splitTopicSegmentByLocalDate(detail.items, seg);
      for (const part of parts) {
        const date = part.date;
        if (!dayMap.has(date)) dayMap.set(date, []);

        const title = stripForTitle(ai?.title) || seg.title || s.title || s.fileName || 'Topic';
        const summary = stripForTitle(ai?.summary) || stripForTitle(seg.prompt) || title;
        const topic = {
          id: topicIdFor(s.id, date, part.startItemIndex, part.endItemIndex),
          date,
          title,
          summary,
          tags: Array.isArray(ai?.tags) ? ai.tags : [],
          source: backend,
          sessionId: s.id,
          sessionRelPath: s.relPath,
          sessionFileName: s.fileName,
          segmentIndex: seg.segmentIndex,
          startItemIndex: part.startItemIndex,
          endItemIndex: part.endItemIndex,
          startTs: part.startTs,
          endTs: part.endTs
        };

        dayMap.get(date).push(topic);
        topicCount += 1;
      }
    }
  }

  const days = [...dayMap.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([date, topics]) => {
      topics.sort((a, b) => {
        const ta = a.startTs ? Date.parse(a.startTs) : 0;
        const tb = b.startTs ? Date.parse(b.startTs) : 0;
        return ta - tb;
      });
      return { date, count: topics.length, topics };
    });

  const out = {
    generatedAt: new Date().toISOString(),
    sessionsDir: SESSIONS_DIR,
    backend,
    model: backend === 'ollama' ? model : null,
    counts: {
      days: days.length,
      topics: topicCount,
      sessions: sessions.length
    },
    days
  };

  await writeJson(TOPICS_FILE, out);
  await writeJson(cachePath, aiCache);

  // Minimal output for scripts.
  // eslint-disable-next-line no-console
  console.log(`Wrote topics index: ${TOPICS_FILE}`);
  // eslint-disable-next-line no-console
  console.log(`Sessions dir: ${SESSIONS_DIR}`);
  // eslint-disable-next-line no-console
  console.log(`Backend: ${backend}${backend === 'ollama' ? ` (${model})` : ''}`);
  // eslint-disable-next-line no-console
  console.log(`Days: ${out.counts.days}, Topics: ${out.counts.topics}, Sessions: ${out.counts.sessions}`);
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
