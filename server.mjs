import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import readline from 'node:readline';

import OpenAI from 'openai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DOTENV_PATH = path.join(__dirname, '.env');

function parseDotEnv(text) {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (!key) continue;

    // Strip surrounding quotes if present.
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function loadDotEnvIfPresent() {
  if (!existsSync(DOTENV_PATH)) return;
  try {
    const parsed = parseDotEnv(readFileSync(DOTENV_PATH, 'utf8'));
    for (const [k, v] of Object.entries(parsed)) {
      if (process.env[k] === undefined) process.env[k] = v;
    }
  } catch {
    // Ignore .env read/parse issues; UI can still configure.
  }
}

loadDotEnvIfPresent();

const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const TOPICS_FILE = process.env.CODEX_TOPICS_FILE || path.join(DATA_DIR, 'topics.json');

const DEFAULT_SESSIONS_DIR = path.join(os.homedir(), '.codex', 'sessions');
const SESSIONS_DIR = process.env.CODEX_SESSIONS_DIR || DEFAULT_SESSIONS_DIR;

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 5179);

function normalizeOpenAIBaseUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';

  // Drop trailing slashes.
  let out = s.replace(/\/+$/, '');
  // Drop a trailing /v1/responses or /responses (common copy/paste mistake).
  out = out.replace(/\/v1\/responses$/i, '');
  out = out.replace(/\/responses$/i, '');
  // Drop a trailing /v1 (common misconfiguration).
  out = out.replace(/\/v1$/i, '');
  // Drop trailing slashes again after removing /v1.
  out = out.replace(/\/+$/, '');
  return out;
}

function splitCommaList(s) {
  return String(s || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

function maskSecret(s) {
  const v = String(s || '');
  if (!v) return '';
  if (v.length <= 8) return '***';
  return `${v.slice(0, 4)}...${v.slice(-4)}`;
}

function getOpenAIConfigFromEnv() {
  const keys = splitCommaList(process.env.OPENAI_API_KEYS || process.env.OPENAI_API_KEY || '');
  const baseUrlRaw = process.env.OPENAI_BASE_URL || '';
  const baseUrl = normalizeOpenAIBaseUrl(baseUrlRaw);
  const model = process.env.OPENAI_MODEL || 'gpt-5.2-codex';
  const timeoutMs = Math.max(1_000, Number(process.env.OPENAI_TIMEOUT_MS || 60_000));

  return {
    keys,
    baseUrl,
    model,
    timeoutMs
  };
}

function getOpenAIRequestBaseURL(cfg) {
  // SDK expects a base URL that includes /v1.
  const normalized = normalizeOpenAIBaseUrl(cfg.baseUrl);
  return normalized ? `${normalized}/v1` : '';
}

function getResponsesPreviewURL(cfg) {
  const normalized = normalizeOpenAIBaseUrl(cfg.baseUrl);
  return normalized ? `${normalized}/v1/responses` : '';
}

let keyCursor = 0;
function pickApiKey(keys) {
  if (!Array.isArray(keys) || keys.length === 0) return '';
  const k = keys[keyCursor % keys.length];
  keyCursor += 1;
  return k;
}

function createOpenAIClient(cfg) {
  const apiKey = pickApiKey(cfg.keys);
  const baseURL = getOpenAIRequestBaseURL(cfg);
  if (!apiKey) throw new Error('Missing OPENAI_API_KEY / OPENAI_API_KEYS');
  if (!baseURL) throw new Error('Missing OPENAI_BASE_URL');

  // Some third-party gateways/WAFs reject the OpenAI SDK's extra telemetry headers.
  // Strip them to maximize compatibility.
  const wrappedFetch = async (url, init = {}) => {
    const headers = new Headers(init.headers || undefined);
    for (const key of [...headers.keys()]) {
      const lower = key.toLowerCase();
      if (lower.startsWith('x-stainless-')) headers.delete(key);
      if (lower === 'user-agent') headers.delete(key);
    }
    // Ensure these are present in a simple form.
    if (!headers.has('accept')) headers.set('accept', 'application/json');
    init.headers = headers;
    return fetch(url, init);
  };

  return new OpenAI({ apiKey, baseURL, timeout: cfg.timeoutMs, maxRetries: 0, fetch: wrappedFetch });
}

async function responsesCreateTextStream(client, params) {
  // Some gateways always return SSE, even when stream=false.
  // Force stream=true and reconstruct output text.
  const stream = await client.responses.create({ ...params, stream: true });

  let text = '';
  let finalResponse = null;

  for await (const ev of stream) {
    if (ev?.type === 'response.output_text.delta' && typeof ev.delta === 'string') {
      text += ev.delta;
      continue;
    }

    if (ev?.type === 'response.completed') {
      finalResponse = ev.response || null;
      continue;
    }

    if (ev?.type === 'response.failed') {
      const msg = ev?.response?.error?.message || 'response.failed';
      throw new Error(msg);
    }
  }

  if (!text && finalResponse && typeof finalResponse.output_text === 'string') {
    text = finalResponse.output_text;
  }

  return { text, finalResponse };
}

async function rawResponsesProbe({ cfg, model, input }) {
  const apiKey = pickApiKey(cfg.keys);
  const base = normalizeOpenAIBaseUrl(cfg.baseUrl);
  if (!apiKey || !base) return null;

  const url = `${base}/v1/responses`;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), cfg.timeoutMs || 60_000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({ model, input }),
      signal: controller.signal
    });

    const textBody = await res.text().catch(() => '');
    return {
      url,
      status: res.status,
      ok: res.ok,
      bodySnippet: truncateText(redactSecrets(textBody), 1200)
    };
  } catch (err) {
    return {
      url,
      ok: false,
      status: null,
      bodySnippet: null,
      error: err instanceof Error ? err.message : String(err)
    };
  } finally {
    clearTimeout(t);
  }
}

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

const indexBuildState = {
  status: 'idle',
  startedAt: null,
  finishedAt: null,
  message: '',
  totalFiles: 0,
  visitedFiles: 0,
  processedFiles: 0,
  skippedFiles: 0,
  errorFiles: 0,
  currentFile: null,
  lastError: null
};

let indexBuildPromise = null;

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

async function readJsonBody(req, limitBytes = 1_000_000) {
  const chunks = [];
  let total = 0;

  for await (const chunk of req) {
    total += chunk.length;
    if (total > limitBytes) throw new Error('Request body too large');
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return null;
  return JSON.parse(raw);
}

function setEnvVar(key, value) {
  if (value === null || value === undefined || value === '') {
    delete process.env[key];
    return;
  }
  process.env[key] = String(value);
}

async function writeDotEnvConfig({ apiKeys, baseUrl, model, timeoutMs }) {
  const keys = splitCommaList(apiKeys);
  const normalizedBaseUrl = normalizeOpenAIBaseUrl(baseUrl);
  const timeout = Math.max(1_000, Number(timeoutMs || 60_000));
  const chosenModel = String(model || 'gpt-5.2-codex').trim();

  const lines = [];
  lines.push('# Third-party OpenAI-compatible gateway (Responses API)');
  if (keys.length > 1) {
    lines.push(`OPENAI_API_KEYS=${keys.join(',')}`);
    lines.push(`OPENAI_API_KEY=${keys[0]}`);
  } else {
    lines.push(`OPENAI_API_KEY=${keys[0] || ''}`);
  }
  lines.push(`OPENAI_BASE_URL=${normalizedBaseUrl}`);
  lines.push(`OPENAI_MODEL=${chosenModel}`);
  lines.push(`OPENAI_TIMEOUT_MS=${timeout}`);
  lines.push('');

  await fs.writeFile(DOTENV_PATH, lines.join('\n'), 'utf8');

  // Apply immediately without restart.
  if (keys.length > 1) {
    setEnvVar('OPENAI_API_KEYS', keys.join(','));
    setEnvVar('OPENAI_API_KEY', keys[0]);
  } else {
    setEnvVar('OPENAI_API_KEYS', '');
    setEnvVar('OPENAI_API_KEY', keys[0] || '');
  }
  setEnvVar('OPENAI_BASE_URL', normalizedBaseUrl);
  setEnvVar('OPENAI_MODEL', chosenModel);
  setEnvVar('OPENAI_TIMEOUT_MS', timeout);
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

function truncateText(raw, maxChars) {
  const s = String(raw || '');
  if (s.length <= maxChars) return s;
  if (maxChars <= 3) return '...';
  return s.slice(0, Math.max(0, maxChars - 3)) + '...';
}

function redactSecrets(raw) {
  let s = String(raw || '');

  // OpenAI-style API keys.
  s = s.replace(/\bsk-[A-Za-z0-9]{10,}\b/g, 'sk-***');
  // Bearer tokens.
  s = s.replace(/\bBearer\s+[A-Za-z0-9._\-]{10,}\b/gi, 'Bearer ***');
  // Common env var patterns.
  s = s.replace(/(OPENAI_API_KEY\s*=\s*)(\S+)/gi, '$1***');
  s = s.replace(/(OPENAI_API_KEYS\s*=\s*)(\S+)/gi, '$1***');
  return s;
}

function extractResponseText(resp) {
  if (resp && typeof resp.output_text === 'string' && resp.output_text.trim()) return resp.output_text;

  const parts = [];
  for (const out of resp?.output || []) {
    const content = out?.content;
    if (!Array.isArray(content)) continue;
    for (const p of content) {
      if (p && typeof p.text === 'string') parts.push(p.text);
    }
  }
  return parts.join('');
}

function extractJsonValue(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    // continue
  }

  const a0 = s.indexOf('[');
  const a1 = s.lastIndexOf(']');
  if (a0 !== -1 && a1 !== -1 && a1 > a0) {
    try {
      return JSON.parse(s.slice(a0, a1 + 1));
    } catch {
      // continue
    }
  }

  const o0 = s.indexOf('{');
  const o1 = s.lastIndexOf('}');
  if (o0 !== -1 && o1 !== -1 && o1 > o0) {
    try {
      return JSON.parse(s.slice(o0, o1 + 1));
    } catch {
      // continue
    }
  }

  return null;
}

function buildSegmentExcerpt(items, seg, maxChars = 1600) {
  const lines = [];
  let used = 0;

  for (let i = seg.startItemIndex; i <= seg.endItemIndex; i += 1) {
    const it = items[i];
    if (!it) continue;

    if (it.kind === 'message') {
      const role = it.role || 'unknown';
      if (role === 'user' && looksLikeHarnessOrMetaText(it.text)) continue;
      const compact = redactSecrets(String(it.text || '')).replace(/\s+/g, ' ').trim();
      if (!compact) continue;
      const clipped = truncateText(compact, 320);
      const line = `${role.toUpperCase()}: ${clipped}`;
      if (used + line.length + 1 > maxChars) break;
      lines.push(line);
      used += line.length + 1;
      continue;
    }

    if (it.kind === 'tool_call') {
      const line = `TOOL_CALL: ${it.name || 'unknown'}`;
      if (used + line.length + 1 > maxChars) break;
      lines.push(line);
      used += line.length + 1;
      continue;
    }
  }

  return lines.join('\n');
}

async function classifySegmentsWithOpenAI({ cfg, segments, items }) {
  if (!segments.length) return new Map();

  const segmentPayload = segments.map((seg) => {
    const prompt = truncateText(redactSecrets(seg.prompt || ''), 900);
    const excerpt = buildSegmentExcerpt(items, seg);
    return {
      segmentIndex: seg.segmentIndex,
      prompt,
      excerpt
    };
  });

  const instructions =
    'You are building an index for coding-assistant chat logs.\n' +
    'For EACH segmentIndex, output a JSON array of objects with keys:\n' +
    '- segmentIndex (number)\n' +
    '- title (short Chinese topic title, <= 12 chars)\n' +
    '- summary (one-sentence Chinese summary)\n' +
    '- tags (2-5 short tags)\n' +
    'Return STRICT JSON only. No markdown, no extra keys.';

  let input = 'Segments:\n';
  for (const seg of segmentPayload) {
    input +=
      `\nSEGMENT ${seg.segmentIndex}\n` +
      `PROMPT: ${seg.prompt}\n` +
      (seg.excerpt ? `EXCERPT:\n${seg.excerpt}\n` : '') +
      '---\n';
  }

  const maxOutput = Math.min(2400, Math.max(400, segmentPayload.length * 180));
  const client = createOpenAIClient(cfg);
  const { text } = await responsesCreateTextStream(client, {
    model: cfg.model,
    input: [
      { role: 'system', content: instructions },
      { role: 'user', content: input }
    ],
    temperature: 0.2,
    max_output_tokens: maxOutput
  });

  const parsed = extractJsonValue(text);
  const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.topics) ? parsed.topics : null;
  if (!Array.isArray(arr)) throw new Error('Model output is not JSON array');

  const byIndex = new Map();
  for (const t of arr) {
    if (!t || typeof t !== 'object') continue;
    const idx = t.segmentIndex;
    if (typeof idx !== 'number') continue;
    byIndex.set(idx, {
      title: typeof t.title === 'string' ? t.title : '',
      summary: typeof t.summary === 'string' ? t.summary : '',
      tags: Array.isArray(t.tags) ? t.tags.filter((x) => typeof x === 'string') : []
    });
  }

  return byIndex;
}

async function readTopicsIndexFile() {
  try {
    const raw = await fs.readFile(TOPICS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function buildDaysFromFiles(files) {
  const dayMap = new Map();
  let topicCount = 0;

  for (const entry of Object.values(files || {})) {
    for (const t of entry?.topics || []) {
      if (!t || !t.date) continue;
      if (!dayMap.has(t.date)) dayMap.set(t.date, []);
      dayMap.get(t.date).push(t);
      topicCount += 1;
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

  return { days, topicCount };
}

async function loadTopicsIndex({ allowFallback = false } = {}) {
  const now = Date.now();
  if (now - topicsCache.atMs < topicsCache.ttlMs && topicsCache.index) return topicsCache.index;

  let index = await readTopicsIndexFile();
  if (!index && allowFallback) {
    index = await computeTopicsIndexHeuristic();
  }

  let normalized;
  if (!index) {
    normalized = {
      needsIndex: true,
      generatedAt: null,
      sessionsDir: SESSIONS_DIR,
      backend: null,
      model: null,
      counts: { days: 0, topics: 0, sessions: 0 },
      days: []
    };
  } else if (Array.isArray(index.days)) {
    // Old format (or precomputed days).
    normalized = {
      needsIndex: false,
      ...index
    };
    if (!normalized.counts) {
      const topics = normalized.days.reduce((acc, d) => acc + (d.count || 0), 0);
      normalized.counts = { days: normalized.days.length, topics, sessions: null };
    }
  } else if (index && typeof index === 'object' && index.version === 2 && index.files) {
    const { days, topicCount } = buildDaysFromFiles(index.files);
    normalized = {
      needsIndex: false,
      ...index,
      days,
      counts: {
        days: days.length,
        topics: topicCount,
        sessions: Object.keys(index.files || {}).length,
        processedFiles: index.counts?.processedFiles ?? null,
        skippedFiles: index.counts?.skippedFiles ?? null,
        errorFiles: index.counts?.errorFiles ?? null
      }
    };
  } else {
    normalized = {
      needsIndex: true,
      generatedAt: null,
      sessionsDir: SESSIONS_DIR,
      backend: null,
      model: null,
      counts: { days: 0, topics: 0, sessions: 0 },
      days: []
    };
  }

  const idToTopic = new Map();
  for (const day of normalized.days || []) {
    for (const t of day.topics || []) {
      if (t && t.id) idToTopic.set(t.id, t);
    }
  }

  topicsCache.atMs = now;
  topicsCache.index = normalized;
  topicsCache.idToTopic = idToTopic;
  return normalized;
}

async function buildTopicsIndexOpenAI({ force = false } = {}) {
  const cfg = getOpenAIConfigFromEnv();
  if (!cfg.keys.length) throw new Error('Missing OPENAI_API_KEY / OPENAI_API_KEYS');
  if (!cfg.baseUrl) throw new Error('Missing OPENAI_BASE_URL');

  const existing = (await readTopicsIndexFile()) || null;
  const existingFiles = existing && existing.version === 2 && existing.files ? existing.files : {};

  const absFiles = await walkJsonlFiles(SESSIONS_DIR);
  const fileInfos = [];

  for (const absPath of absFiles) {
    const relPath = safeRelPath(absPath);
    if (!relPath) continue;
    let stat;
    try {
      stat = await fs.stat(absPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    fileInfos.push({
      absPath,
      relPath,
      fileName: path.basename(absPath),
      mtimeMs: stat.mtimeMs,
      size: stat.size
    });
  }

  fileInfos.sort((a, b) => (a.relPath < b.relPath ? -1 : 1));

  indexBuildState.totalFiles = fileInfos.length;
  indexBuildState.visitedFiles = 0;
  indexBuildState.currentFile = null;
  indexBuildState.message = fileInfos.length ? 'Indexing...' : 'No sessions found';

  const outFiles = {};
  let processedFiles = 0;
  let skippedFiles = 0;
  let errorFiles = 0;

  for (const [i, f] of fileInfos.entries()) {
    indexBuildState.totalFiles = fileInfos.length;
    indexBuildState.visitedFiles = i + 1;
    indexBuildState.currentFile = f.relPath;
    indexBuildState.message = `Indexing ${i + 1}/${fileInfos.length}`;

    const existingEntry = existingFiles[f.relPath];
    if (
      !force &&
      existingEntry &&
      existingEntry.mtimeMs === f.mtimeMs &&
      existingEntry.size === f.size
    ) {
      outFiles[f.relPath] = existingEntry;
      skippedFiles += 1;
      indexBuildState.skippedFiles = skippedFiles;
      continue;
    }

    try {
      const detail = await parseSessionDetail(f.absPath);
      const segments = segmentSessionItemsIntoTopics(detail.items);
      const byIndex = await classifySegmentsWithOpenAI({ cfg, segments, items: detail.items });

      const topics = [];
      for (const seg of segments) {
        const ai = byIndex.get(seg.segmentIndex) || {};
        const parts = splitTopicSegmentByLocalDate(detail.items, seg);
        for (const part of parts) {
          const date = part.date;
          const title = stripForTitle(ai.title) || seg.title || f.fileName;
          const summary = stripForTitle(ai.summary) || stripForTitle(seg.prompt) || title;
          const tags = Array.isArray(ai.tags) ? ai.tags.slice(0, 8).map((x) => stripForTitle(x)) : [];
          topics.push({
            id: topicIdFromParts({
              sessionId: detail.id,
              date,
              startItemIndex: part.startItemIndex,
              endItemIndex: part.endItemIndex
            }),
            date,
            title,
            summary,
            tags,
            source: 'openai',
            model: cfg.model,
            sessionId: detail.id,
            sessionRelPath: f.relPath,
            sessionFileName: f.fileName,
            segmentIndex: seg.segmentIndex,
            startItemIndex: part.startItemIndex,
            endItemIndex: part.endItemIndex,
            startTs: part.startTs,
            endTs: part.endTs
          });
        }
      }

      outFiles[f.relPath] = {
        relPath: f.relPath,
        fileName: f.fileName,
        sessionId: detail.id,
        startTime: detail.startTime,
        mtimeMs: f.mtimeMs,
        size: f.size,
        processedAt: new Date().toISOString(),
        model: cfg.model,
        topics
      };

      processedFiles += 1;
      indexBuildState.processedFiles = processedFiles;
    } catch (err) {
      errorFiles += 1;
      indexBuildState.errorFiles = errorFiles;
      indexBuildState.lastError = err instanceof Error ? err.message : String(err);

      // Keep existing entry if we have one, to avoid losing already-built index.
      if (existingEntry) outFiles[f.relPath] = existingEntry;
    }
  }

  // Prune deleted files (only keep those we saw this run).
  const seen = new Set(fileInfos.map((x) => x.relPath));
  for (const [rel, entry] of Object.entries(outFiles)) {
    if (!seen.has(rel)) delete outFiles[rel];
    if (!entry) delete outFiles[rel];
  }

  const { days, topicCount } = buildDaysFromFiles(outFiles);
  const out = {
    version: 2,
    generatedAt: new Date().toISOString(),
    sessionsDir: SESSIONS_DIR,
    backend: 'openai',
    gateway: {
      baseUrl: cfg.baseUrl,
      responsesUrl: getResponsesPreviewURL(cfg)
    },
    model: cfg.model,
    counts: {
      days: days.length,
      topics: topicCount,
      sessions: Object.keys(outFiles).length,
      processedFiles,
      skippedFiles,
      errorFiles
    },
    files: outFiles,
    days
  };

  await fs.mkdir(path.dirname(TOPICS_FILE), { recursive: true });
  await fs.writeFile(TOPICS_FILE, JSON.stringify(out, null, 2) + '\n', 'utf8');

  // Refresh cache for API reads.
  topicsCache.atMs = 0;
  await loadTopicsIndex({ allowFallback: false });
  return out;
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

function resetIndexBuildState() {
  indexBuildState.status = 'idle';
  indexBuildState.startedAt = null;
  indexBuildState.finishedAt = null;
  indexBuildState.message = '';
  indexBuildState.totalFiles = 0;
  indexBuildState.visitedFiles = 0;
  indexBuildState.processedFiles = 0;
  indexBuildState.skippedFiles = 0;
  indexBuildState.errorFiles = 0;
  indexBuildState.currentFile = null;
  indexBuildState.lastError = null;
}

function startIndexBuild({ force = false } = {}) {
  if (indexBuildPromise) return;

  resetIndexBuildState();
  indexBuildState.status = 'running';
  indexBuildState.startedAt = new Date().toISOString();
  indexBuildState.message = 'Starting...';

  indexBuildPromise = (async () => {
    try {
      await buildTopicsIndexOpenAI({ force });
      indexBuildState.status = 'done';
      indexBuildState.message = 'Done';
    } catch (err) {
      indexBuildState.status = 'error';
      indexBuildState.message = 'Failed';
      indexBuildState.lastError = err instanceof Error ? err.message : String(err);
    } finally {
      indexBuildState.finishedAt = new Date().toISOString();
      indexBuildState.currentFile = null;
      indexBuildPromise = null;
    }
  })();
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (url.pathname === '/api/config' && req.method === 'GET') {
      const cfg = getOpenAIConfigFromEnv();
      return json(res, 200, {
        openai: {
          hasKey: cfg.keys.length > 0,
          keysMasked: cfg.keys.map(maskSecret),
          baseUrl: cfg.baseUrl,
          baseURLv1: getOpenAIRequestBaseURL(cfg),
          responsesURL: getResponsesPreviewURL(cfg),
          model: cfg.model,
          timeoutMs: cfg.timeoutMs
        }
      });
    }

    if (url.pathname === '/api/config' && req.method === 'POST') {
      const body = (await readJsonBody(req)) || {};
      const current = getOpenAIConfigFromEnv();
      const apiKeys =
        (typeof body.apiKeys === 'string' && body.apiKeys.trim()) ||
        (typeof body.apiKey === 'string' && body.apiKey.trim()) ||
        current.keys.join(',');
      const baseUrl =
        (typeof body.baseUrl === 'string' && body.baseUrl.trim()) ||
        current.baseUrl ||
        '';
      const model = (typeof body.model === 'string' && body.model.trim()) || current.model || '';
      const timeoutMs = body.timeoutMs ?? current.timeoutMs;

      await writeDotEnvConfig({ apiKeys, baseUrl, model, timeoutMs });
      // Refresh config-derived computations.
      topicsCache.atMs = 0;
      const cfg = getOpenAIConfigFromEnv();
      return json(res, 200, {
        ok: true,
        openai: {
          hasKey: cfg.keys.length > 0,
          keysMasked: cfg.keys.map(maskSecret),
          baseUrl: cfg.baseUrl,
          baseURLv1: getOpenAIRequestBaseURL(cfg),
          responsesURL: getResponsesPreviewURL(cfg),
          model: cfg.model,
          timeoutMs: cfg.timeoutMs
        }
      });
    }

    if (url.pathname === '/api/config/test' && req.method === 'POST') {
      const body = (await readJsonBody(req)) || {};
      const cfg = getOpenAIConfigFromEnv();
      const override = {
        keys: splitCommaList(body.apiKeys || body.apiKey || cfg.keys.join(',')),
        baseUrl: normalizeOpenAIBaseUrl(body.baseUrl || cfg.baseUrl),
        model: String(body.model || cfg.model).trim(),
        timeoutMs: Math.max(1_000, Number(body.timeoutMs || cfg.timeoutMs || 60_000))
      };

      const diag = {
        baseUrl: override.baseUrl,
        baseURLv1: getOpenAIRequestBaseURL(override),
        responsesURL: getResponsesPreviewURL(override),
        model: override.model,
        hasKey: override.keys.length > 0,
        keyMasked: override.keys[0] ? maskSecret(override.keys[0]) : ''
      };

      const t0 = Date.now();
      try {
        const client = createOpenAIClient(override);
        const { text } = await responsesCreateTextStream(client, {
          model: override.model,
          input: [{ role: 'user', content: 'Reply with exactly: ok' }],
          max_output_tokens: 16,
          temperature: 0
        });

        const outputText = String(text || '').trim();
        return json(res, 200, {
          ok: true,
          latencyMs: Date.now() - t0,
          ...diag,
          outputText
        });
      } catch (err) {
        const probe = await rawResponsesProbe({
          cfg: override,
          model: override.model,
          input: [{ role: 'user', content: 'ok' }]
        });

        return json(res, 200, {
          ok: false,
          latencyMs: Date.now() - t0,
          ...diag,
          error: err instanceof Error ? err.message : String(err),
          probe
        });
      }
    }

    if (url.pathname === '/api/index/status' && req.method === 'GET') {
      const cfg = getOpenAIConfigFromEnv();
      const idx = await loadTopicsIndex({ allowFallback: false });
      return json(res, 200, {
        build: { ...indexBuildState },
        index: {
          needsIndex: Boolean(idx.needsIndex),
          generatedAt: idx.generatedAt || null,
          backend: idx.backend || null,
          model: idx.model || null,
          counts: idx.counts || null
        },
        openai: {
          hasKey: cfg.keys.length > 0,
          baseUrl: cfg.baseUrl,
          responsesURL: getResponsesPreviewURL(cfg),
          model: cfg.model
        }
      });
    }

    if (url.pathname === '/api/index/build' && req.method === 'POST') {
      const body = (await readJsonBody(req)) || {};
      const force = Boolean(body.force);
      startIndexBuild({ force });
      return json(res, 200, { ok: true, build: { ...indexBuildState } });
    }

    if (url.pathname === '/api/health') {
      const cfg = getOpenAIConfigFromEnv();
      return json(res, 200, {
        ok: true,
        sessionsDir: SESSIONS_DIR,
        topicsFile: TOPICS_FILE,
        openai: {
          hasKey: cfg.keys.length > 0,
          baseUrl: cfg.baseUrl,
          responsesURL: getResponsesPreviewURL(cfg),
          model: cfg.model
        }
      });
    }

    if (url.pathname === '/api/topics') {
      const idx = await loadTopicsIndex({ allowFallback: false });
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
        needsIndex: Boolean(idx.needsIndex),
        generatedAt: idx.generatedAt,
        sessionsDir: idx.sessionsDir,
        backend: idx.backend,
        model: idx.model || null,
        counts: { ...idx.counts, topics: count, days: cappedDays.length },
        days: cappedDays
      });
    }

    const matchTopic = url.pathname.match(/^\/api\/topics\/([a-f0-9]{16})$/i);
    if (matchTopic) {
      const topicId = matchTopic[1];
      await loadTopicsIndex({ allowFallback: false });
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
  normalizeOpenAIBaseUrl,
  getOpenAIConfigFromEnv,
  getOpenAIRequestBaseURL,
  getResponsesPreviewURL,
  responsesCreateTextStream,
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
  buildTopicsIndexOpenAI,
  loadSessionsIndex
};
