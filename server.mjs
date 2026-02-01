import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import readline from 'node:readline';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const TOPICS_FILE = process.env.CODEX_TOPICS_FILE || path.join(DATA_DIR, 'topics.json');

const DEFAULT_SESSIONS_DIR = path.join(os.homedir(), '.codex', 'sessions');
const SESSIONS_DIR = process.env.CODEX_SESSIONS_DIR || DEFAULT_SESSIONS_DIR;

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 5179);

const cache = {
  atMs: 0,
  ttlMs: 2000,
  sessions: [],
  idToPath: new Map()
};

const topicsCache = {
  atMs: 0,
  ttlMs: 2000,
  index: null,
  idToTopic: new Map()
};

function json(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body)
  });
  res.end(body);
}

function text(res, statusCode, body, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(statusCode, {
    'content-type': contentType,
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body)
  });
  res.end(body);
}

function notFound(res) {
  text(res, 404, 'Not Found');
}

function badRequest(res, message) {
  json(res, 400, { error: message });
}

function stableIdFromPath(p) {
  return crypto.createHash('sha1').update(p).digest('hex').slice(0, 16);
}

function safeRelPath(absPath) {
  const rel = path.relative(SESSIONS_DIR, absPath);
  // If absPath is outside SESSIONS_DIR, rel will start with ..
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel;
}

function extractMessageText(content) {
  // Codex payload uses an array of content parts like: [{type:'input_text', text:'...'}]
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('');
  }
  return '';
}

function stripForTitle(s) {
  const oneLine = String(s || '').replace(/\s+/g, ' ').trim();
  if (!oneLine) return '';
  return oneLine.length > 80 ? oneLine.slice(0, 77) + '...' : oneLine;
}

function looksLikeHarnessOrMetaText(raw) {
  const s = String(raw || '').trim();
  if (!s) return true;
  // Codex session files often include harness/system dumps as "user" messages.
  // These are not useful as a timeline title.
  const lower = s.toLowerCase();
  if (lower.includes('<environment_context>')) return true;
  if (lower.includes('<permissions instructions>')) return true;
  if (lower.includes('agets.md instructions') || lower.includes('agents.md instructions')) return true;
  if (lower.startsWith('<environment_context')) return true;
  if (lower.startsWith('# agents.md instructions')) return true;
  if (lower.startsWith('<role>') || lower.includes('you are gpt-')) return true;
  // Heuristic: lots of angle brackets usually means system XML-ish context.
  const brackets = (s.match(/[<>]/g) || []).length;
  if (s.length >= 120 && brackets >= 10) return true;
  return false;
}

function localDateKeyFromTs(ts) {
  if (!ts) return null;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function topicIdFromParts({ sessionId, date, startItemIndex, endItemIndex }) {
  const raw = `${sessionId}:${date}:${startItemIndex}:${endItemIndex}`;
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16);
}

function segmentSessionItemsIntoTopics(items) {
  // Strategy (offline-friendly, no-model default):
  // - Start a new topic at each non-harness user message.
  // - Everything until the next topic boundary belongs to that topic.
  const segments = [];
  let current = null;

  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    if (it?.kind === 'message' && it.role === 'user' && !looksLikeHarnessOrMetaText(it.text)) {
      if (current) {
        current.endItemIndex = i - 1;
        segments.push(current);
      }

      current = {
        segmentIndex: segments.length,
        startItemIndex: i,
        endItemIndex: i,
        title: stripForTitle(it.text) || 'Topic',
        prompt: it.text || '',
        startTs: it.ts || null,
        endTs: it.ts || null
      };
      continue;
    }

    if (current) {
      current.endItemIndex = i;
      current.endTs = it?.ts || current.endTs;
    }
  }

  if (current) {
    segments.push(current);
  }

  // If we couldn't find any good user prompt, fall back to a single topic covering the whole session.
  if (segments.length === 0 && items.length) {
    const first = items.find((x) => x && x.ts) || items[0];
    const last = [...items].reverse().find((x) => x && x.ts) || items[items.length - 1];
    segments.push({
      segmentIndex: 0,
      startItemIndex: 0,
      endItemIndex: items.length - 1,
      title: 'Session',
      prompt: '',
      startTs: first?.ts || null,
      endTs: last?.ts || null
    });
  }

  return segments;
}

function splitTopicSegmentByLocalDate(items, segment) {
  // Sessions can span multiple calendar days; split the segment into day parts
  // so the UI can show a date -> topic view.
  const parts = [];
  let cur = null;

  for (let i = segment.startItemIndex; i <= segment.endItemIndex; i += 1) {
    const it = items[i];
    const date = localDateKeyFromTs(it?.ts);
    if (!date) continue;

    if (!cur || cur.date !== date) {
      if (cur) parts.push(cur);
      cur = {
        date,
        startItemIndex: i,
        endItemIndex: i,
        startTs: it?.ts || null,
        endTs: it?.ts || null
      };
      continue;
    }

    cur.endItemIndex = i;
    cur.endTs = it?.ts || cur.endTs;
  }

  if (cur) parts.push(cur);
  return parts;
}

async function* readJsonl(absPath) {
  const stream = createReadStream(absPath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        yield JSON.parse(trimmed);
      } catch {
        // Skip malformed lines; Codex shouldn't generate them, but don't crash the UI.
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}

async function parseSessionMetaAndTitle(absPath, maxLines = 300) {
  let meta = null;
  let title = '';
  let preview = '';
  let firstTs = null;
  let lines = 0;

  for await (const evt of readJsonl(absPath)) {
    lines += 1;
    if (!firstTs && evt && typeof evt.timestamp === 'string') firstTs = evt.timestamp;

    if (!meta && evt?.type === 'session_meta') {
      const p = evt.payload || {};
      meta = {
        id: p.id || null,
        timestamp: p.timestamp || evt.timestamp || null,
        cwd: p.cwd || null,
        originator: p.originator || null,
        cli_version: p.cli_version || null,
        model_provider: p.model_provider || null,
        model: p.model || null
      };
      // Don't break; we still want the first user message for title.
    }

    if (!title && evt?.type === 'response_item' && evt?.payload?.type === 'message') {
      const role = evt.payload.role;
      if (role === 'user') {
        const raw = extractMessageText(evt.payload.content);
        if (looksLikeHarnessOrMetaText(raw)) continue;
        const cleaned = stripForTitle(raw);
        if (cleaned) {
          title = cleaned;
          preview = cleaned;
        }
      }
    }

    if (lines >= maxLines && meta && title) break;
    if (lines >= maxLines && meta && firstTs) break;
  }

  const rel = safeRelPath(absPath);
  const fileName = path.basename(absPath);
  const id = meta?.id || stableIdFromPath(rel || absPath);
  const startTime = meta?.timestamp || firstTs;

  if (!title) title = fileName;
  if (!preview) preview = title;

  return {
    id,
    fileName,
    relPath: rel,
    absPath,
    startTime,
    title,
    preview,
    meta
  };
}

async function walkJsonlFiles(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = await fs.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const abs = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(abs);
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        out.push(abs);
      }
    }
  }
  return out;
}

async function loadSessionsIndex() {
  const now = Date.now();
  if (now - cache.atMs < cache.ttlMs && cache.sessions.length) return cache;

  const absFiles = await walkJsonlFiles(SESSIONS_DIR);
  const sessions = [];
  const idToPath = new Map();

  // Parse in series to keep memory predictable; can parallelize later if needed.
  for (const absPath of absFiles) {
    try {
      const info = await parseSessionMetaAndTitle(absPath);
      if (!info.relPath) continue;
      sessions.push({
        id: info.id,
        startTime: info.startTime,
        title: info.title,
        preview: info.preview,
        fileName: info.fileName,
        relPath: info.relPath,
        cwd: info.meta?.cwd || null,
        cli_version: info.meta?.cli_version || null,
        model_provider: info.meta?.model_provider || null
      });
      idToPath.set(info.id, absPath);
    } catch {
      // Skip unreadable files.
    }
  }

  sessions.sort((a, b) => {
    const ta = a.startTime ? Date.parse(a.startTime) : 0;
    const tb = b.startTime ? Date.parse(b.startTime) : 0;
    return ta - tb;
  });

  cache.atMs = now;
  cache.sessions = sessions;
  cache.idToPath = idToPath;
  return cache;
}

function normalizeSessionEvent(evt) {
  const ts = typeof evt?.timestamp === 'string' ? evt.timestamp : null;

  if (evt?.type === 'session_meta') {
    return {
      ts,
      kind: 'meta',
      meta: evt.payload || {}
    };
  }

  if (evt?.type === 'response_item') {
    const p = evt.payload || {};
    if (p.type === 'message') {
      return {
        ts,
        kind: 'message',
        role: p.role || null,
        text: extractMessageText(p.content)
      };
    }
    if (p.type === 'function_call') {
      return {
        ts,
        kind: 'tool_call',
        name: p.name || null,
        arguments: p.arguments || null,
        call_id: p.call_id || null
      };
    }
    if (p.type === 'function_call_output') {
      return {
        ts,
        kind: 'tool_output',
        call_id: p.call_id || null,
        output: p.output || null
      };
    }
    if (p.type === 'reasoning') {
      return {
        ts,
        kind: 'reasoning',
        summary: p.summary || null
      };
    }
  }

  // Keep anything else only in debug mode.
  return {
    ts,
    kind: 'event',
    type: evt?.type || null,
    payload: evt?.payload || null
  };
}

async function parseSessionDetail(absPath, { debug = false } = {}) {
  const rel = safeRelPath(absPath);
  if (!rel) throw new Error('Path escapes sessions dir');

  let meta = null;
  let firstTs = null;
  const items = [];
  let counts = {
    events: 0,
    messages: 0,
    tool_calls: 0,
    tool_outputs: 0
  };

  for await (const evt of readJsonl(absPath)) {
    counts.events += 1;
    if (!firstTs && typeof evt?.timestamp === 'string') firstTs = evt.timestamp;

    if (!meta && evt?.type === 'session_meta') {
      meta = evt.payload || null;
    }

    const normalized = normalizeSessionEvent(evt);
    if (normalized.kind === 'message') counts.messages += 1;
    if (normalized.kind === 'tool_call') counts.tool_calls += 1;
    if (normalized.kind === 'tool_output') counts.tool_outputs += 1;

    if (!debug) {
      if (
        normalized.kind !== 'message' &&
        normalized.kind !== 'tool_call' &&
        normalized.kind !== 'tool_output'
      ) {
        continue;
      }
    }
    items.push(normalized);
  }

  const id = meta?.id || stableIdFromPath(rel);
  const startTime = meta?.timestamp || firstTs;

  return {
    id,
    startTime,
    file: {
      relPath: rel,
      fileName: path.basename(absPath)
    },
    meta: meta
      ? {
          id: meta.id || null,
          timestamp: meta.timestamp || null,
          cwd: meta.cwd || null,
          originator: meta.originator || null,
          cli_version: meta.cli_version || null,
          source: meta.source || null,
          model_provider: meta.model_provider || null,
          model: meta.model || null
        }
      : null,
    counts,
    items
  };
}

async function parseSessionDetailRange(
  absPath,
  { startItemIndex = 0, endItemIndex = Number.POSITIVE_INFINITY, debug = false } = {}
) {
  const rel = safeRelPath(absPath);
  if (!rel) throw new Error('Path escapes sessions dir');

  let meta = null;
  let firstTs = null;
  const items = [];
  let filteredIndex = -1;

  for await (const evt of readJsonl(absPath)) {
    if (!firstTs && typeof evt?.timestamp === 'string') firstTs = evt.timestamp;

    if (!meta && evt?.type === 'session_meta') {
      meta = evt.payload || null;
    }

    const normalized = normalizeSessionEvent(evt);

    if (!debug) {
      if (
        normalized.kind !== 'message' &&
        normalized.kind !== 'tool_call' &&
        normalized.kind !== 'tool_output'
      ) {
        continue;
      }
    }

    filteredIndex += 1;
    if (filteredIndex < startItemIndex) continue;
    if (filteredIndex > endItemIndex) break;
    items.push(normalized);
  }

  const id = meta?.id || stableIdFromPath(rel);
  const startTime = meta?.timestamp || firstTs;

  return {
    id,
    startTime,
    file: {
      relPath: rel,
      fileName: path.basename(absPath)
    },
    meta: meta
      ? {
          id: meta.id || null,
          timestamp: meta.timestamp || null,
          cwd: meta.cwd || null,
          originator: meta.originator || null,
          cli_version: meta.cli_version || null,
          source: meta.source || null,
          model_provider: meta.model_provider || null,
          model: meta.model || null
        }
      : null,
    range: { startItemIndex, endItemIndex },
    items
  };
}

async function computeTopicsIndexHeuristic() {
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
      const parts = splitTopicSegmentByLocalDate(detail.items, seg);
      for (const part of parts) {
        const date = part.date;
        if (!dayMap.has(date)) dayMap.set(date, []);

        const title = seg.title || s.title || s.fileName || 'Topic';
        const topic = {
          id: topicIdFromParts({
            sessionId: s.id,
            date,
            startItemIndex: part.startItemIndex,
            endItemIndex: part.endItemIndex
          }),
          date,
          title,
          summary: stripForTitle(seg.prompt) || title,
          source: 'heuristic',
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

  return {
    generatedAt: new Date().toISOString(),
    sessionsDir: SESSIONS_DIR,
    backend: 'heuristic',
    counts: {
      days: days.length,
      topics: topicCount,
      sessions: sessions.length
    },
    days
  };
}

async function loadTopicsIndex({ preferFile = true } = {}) {
  const now = Date.now();
  if (now - topicsCache.atMs < topicsCache.ttlMs && topicsCache.index) return topicsCache.index;

  let index = null;
  if (preferFile) {
    try {
      const raw = await fs.readFile(TOPICS_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.sessionsDir && Array.isArray(parsed.days)) {
        index = parsed;
      }
    } catch {
      // No precomputed topics index.
    }
  }

  if (!index) {
    index = await computeTopicsIndexHeuristic();
  }

  const idToTopic = new Map();
  for (const day of index.days || []) {
    for (const t of day.topics || []) {
      if (t && t.id) idToTopic.set(t.id, t);
    }
  }

  topicsCache.atMs = now;
  topicsCache.index = index;
  topicsCache.idToTopic = idToTopic;
  return index;
}

async function serveStatic(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const reqPath = url.pathname === '/' ? '/index.html' : url.pathname;
  const abs = path.join(PUBLIC_DIR, path.normalize(reqPath));
  if (!abs.startsWith(PUBLIC_DIR)) return notFound(res);

  let stat;
  try {
    stat = await fs.stat(abs);
  } catch {
    return notFound(res);
  }
  if (!stat.isFile()) return notFound(res);

  const ext = path.extname(abs).toLowerCase();
  const contentType =
    ext === '.html'
      ? 'text/html; charset=utf-8'
      : ext === '.css'
        ? 'text/css; charset=utf-8'
        : ext === '.js'
          ? 'application/javascript; charset=utf-8'
          : 'application/octet-stream';

  const data = await fs.readFile(abs);
  res.writeHead(200, {
    'content-type': contentType,
    'cache-control': 'no-store',
    'content-length': data.length
  });
  res.end(data);
}

function sessionHeuristicSummary(sessionListItem) {
  // Placeholder hook: replace with AI summary later.
  return {
    summary: sessionListItem.preview || sessionListItem.title || '',
    source: 'heuristic'
  };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (url.pathname === '/api/health') {
      return json(res, 200, {
        ok: true,
        sessionsDir: SESSIONS_DIR,
        topicsFile: TOPICS_FILE
      });
    }

    if (url.pathname === '/api/topics') {
      const idx = await loadTopicsIndex({ preferFile: true });
      const q = (url.searchParams.get('q') || '').toLowerCase().trim();
      const date = (url.searchParams.get('date') || '').trim();
      const limitRaw = url.searchParams.get('limit') || '500';
      const limit = Math.max(1, Math.min(5000, Number(limitRaw) || 500));

      let days = idx.days || [];
      if (date) {
        days = days.filter((d) => d.date === date);
      }
      if (q) {
        days = days
          .map((d) => {
            const topics = (d.topics || []).filter((t) =>
              [t.title, t.summary, t.sessionFileName, t.sessionRelPath]
                .filter(Boolean)
                .some((v) => String(v).toLowerCase().includes(q))
            );
            return { ...d, topics, count: topics.length };
          })
          .filter((d) => d.count > 0);
      }

      // Apply a global cap to keep payload manageable.
      let remaining = limit;
      const cappedDays = [];
      for (const d of days) {
        if (remaining <= 0) break;
        const topics = (d.topics || []).slice(0, remaining);
        remaining -= topics.length;
        cappedDays.push({ ...d, topics, count: topics.length });
      }

      const count = cappedDays.reduce((acc, d) => acc + (d.count || 0), 0);
      return json(res, 200, {
        generatedAt: idx.generatedAt,
        sessionsDir: idx.sessionsDir,
        backend: idx.backend,
        counts: { ...idx.counts, topics: count, days: cappedDays.length },
        days: cappedDays
      });
    }

    const matchTopic = url.pathname.match(/^\/api\/topics\/([a-f0-9]{16})$/i);
    if (matchTopic) {
      const topicId = matchTopic[1];
      await loadTopicsIndex({ preferFile: true });
      const topic = topicsCache.idToTopic.get(topicId);
      if (!topic) return notFound(res);

      const absPath = path.join(SESSIONS_DIR, topic.sessionRelPath);
      const range = await parseSessionDetailRange(absPath, {
        startItemIndex: topic.startItemIndex,
        endItemIndex: topic.endItemIndex
      });

      return json(res, 200, {
        topic,
        session: {
          id: range.id,
          startTime: range.startTime,
          file: range.file,
          meta: range.meta
        },
        items: range.items
      });
    }

    if (url.pathname === '/api/sessions') {
      const { sessions } = await loadSessionsIndex();
      const q = (url.searchParams.get('q') || '').toLowerCase().trim();
      const order = (url.searchParams.get('order') || 'asc').toLowerCase();
      const limitRaw = url.searchParams.get('limit') || '200';
      const limit = Math.max(1, Math.min(1000, Number(limitRaw) || 200));
      const date = (url.searchParams.get('date') || '').trim();

      let out = sessions;
      if (q) {
        out = out.filter((s) =>
          [s.title, s.preview, s.cwd, s.fileName, s.relPath]
            .filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(q))
        );
      }
      if (date) {
        out = out.filter((s) => (s.startTime || '').startsWith(date));
      }

      out = [...out];
      if (order === 'desc') out.reverse();
      out = out.slice(0, limit);

      return json(res, 200, {
        sessionsDir: SESSIONS_DIR,
        count: out.length,
        sessions: out
      });
    }

    const matchDetail = url.pathname.match(/^\/api\/sessions\/([a-f0-9\-]{8,64})$/i);
    if (matchDetail) {
      const id = matchDetail[1];
      const { idToPath, sessions } = await loadSessionsIndex();
      const absPath = idToPath.get(id);
      if (!absPath) return notFound(res);
      const debug = url.searchParams.get('debug') === '1';
      const detail = await parseSessionDetail(absPath, { debug });
      const listItem = sessions.find((s) => s.id === id) || null;
      return json(res, 200, {
        ...detail,
        title: listItem?.title || detail.file.fileName,
        preview: listItem?.preview || null
      });
    }

    const matchSummary = url.pathname.match(/^\/api\/sessions\/([a-f0-9\-]{8,64})\/summary$/i);
    if (matchSummary) {
      const id = matchSummary[1];
      const { sessions } = await loadSessionsIndex();
      const listItem = sessions.find((s) => s.id === id);
      if (!listItem) return notFound(res);
      return json(res, 200, sessionHeuristicSummary(listItem));
    }

    if (req.method !== 'GET') return badRequest(res, 'Only GET supported');
    return serveStatic(req, res);
  } catch (err) {
    return json(res, 500, {
      error: 'Server error',
      message: err instanceof Error ? err.message : String(err)
    });
  }
});

function isMainModule() {
  // When imported (e.g. tests), don't start listening.
  const argv1 = process.argv[1];
  if (!argv1) return false;
  return import.meta.url === pathToFileURL(path.resolve(argv1)).href;
}

if (isMainModule()) {
  server.listen(PORT, HOST, () => {
    // Keep output minimal; user can open URL manually.
    // eslint-disable-next-line no-console
    console.log(`Codex timeline running at http://${HOST}:${PORT}`);
    // eslint-disable-next-line no-console
    console.log(`Reading sessions from: ${SESSIONS_DIR}`);
  });
}

export {
  DEFAULT_SESSIONS_DIR,
  SESSIONS_DIR,
  DATA_DIR,
  TOPICS_FILE,
  HOST,
  PORT,
  extractMessageText,
  looksLikeHarnessOrMetaText,
  stripForTitle,
  localDateKeyFromTs,
  topicIdFromParts,
  segmentSessionItemsIntoTopics,
  splitTopicSegmentByLocalDate,
  safeRelPath,
  stableIdFromPath,
  readJsonl,
  parseSessionMetaAndTitle,
  normalizeSessionEvent,
  parseSessionDetail,
  parseSessionDetailRange,
  computeTopicsIndexHeuristic,
  loadTopicsIndex,
  loadSessionsIndex
};
