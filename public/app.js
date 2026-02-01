function fmtTs(iso) {
  if (!iso) return 'unknown';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace('T', ' ').replace('Z', 'Z');
}

function fmtTime(iso) {
  if (!iso) return '--:--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--:--';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (v === null || v === undefined) continue;
    else node.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    if (typeof child === 'string') node.appendChild(document.createTextNode(child));
    else node.appendChild(child);
  }
  return node;
}

async function api(path) {
  return apiEx(path);
}

async function apiEx(path, { method = 'GET', body = null } = {}) {
  const headers = { accept: 'application/json' };
  const init = { method, headers };
  if (body !== null) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(path, init);
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = data && typeof data.message === 'string' ? data.message : `${res.status} ${res.statusText}`;
    throw new Error(msg);
  }
  return data;
}

const daysRoot = document.getElementById('days');
const drawer = document.getElementById('drawer');
const drawerTitle = document.getElementById('drawerTitle');
const drawerMeta = document.getElementById('drawerMeta');
const drawerBody = document.getElementById('drawerBody');

const q = document.getElementById('q');
const date = document.getElementById('date');

document.getElementById('refresh').addEventListener('click', () => load());

// Settings UI
const settings = document.getElementById('settings');
const settingsBtn = document.getElementById('settingsBtn');
const settingsClose = document.getElementById('settingsClose');
const cfgStatus = document.getElementById('cfgStatus');
const apiKeys = document.getElementById('apiKeys');
const apiKeysHint = document.getElementById('apiKeysHint');
const baseUrl = document.getElementById('baseUrl');
const previewUrl = document.getElementById('previewUrl');
const model = document.getElementById('model');
const timeoutMs = document.getElementById('timeoutMs');
const saveCfg = document.getElementById('saveCfg');
const testCfg = document.getElementById('testCfg');
const buildIndex = document.getElementById('buildIndex');
const forceIndex = document.getElementById('forceIndex');
const progressFill = document.getElementById('progressFill');
const buildStatus = document.getElementById('buildStatus');

let statusPollTimer = null;
let lastBuildStatus = null;
document.getElementById('close').addEventListener('click', () => closeDrawer());
drawer.addEventListener('click', (e) => {
  if (e.target === drawer) closeDrawer();
});

settingsBtn.addEventListener('click', () => openSettings());
settingsClose.addEventListener('click', () => closeSettings());
settings.addEventListener('click', (e) => {
  if (e.target === settings) closeSettings();
});

baseUrl.addEventListener('input', () => updatePreview());

saveCfg.addEventListener('click', async () => {
  try {
    await apiEx('/api/config', {
      method: 'POST',
      body: {
        apiKeys: apiKeys.value,
        baseUrl: baseUrl.value,
        model: model.value,
        timeoutMs: timeoutMs.value ? Number(timeoutMs.value) : undefined
      }
    });
    apiKeys.value = '';
    await refreshSettings();
  } catch (err) {
    apiKeysHint.textContent = `Save failed: ${String(err && err.message ? err.message : err)}`;
  }
});

testCfg.addEventListener('click', async () => {
  apiKeysHint.textContent = '';
  try {
    const r = await apiEx('/api/config/test', {
      method: 'POST',
      body: {
        apiKeys: apiKeys.value,
        baseUrl: baseUrl.value,
        model: model.value,
        timeoutMs: timeoutMs.value ? Number(timeoutMs.value) : undefined
      }
    });

    if (r.ok) {
      apiKeysHint.textContent = `Test OK (${r.latencyMs}ms): ${r.outputText}`;
      return;
    }

    const probe = r.probe;
    const probeLine = probe
      ? `Probe: ${probe.status ?? 'ERR'} ${probe.url || ''} ${probe.bodySnippet ? `\n${probe.bodySnippet}` : ''}`
      : '';

    apiKeysHint.textContent =
      `Test failed: ${r.error || 'unknown error'}\n` +
      `responsesURL: ${r.responsesURL || ''}\n` +
      probeLine;
  } catch (err) {
    apiKeysHint.textContent = `Test failed: ${String(err && err.message ? err.message : err)}`;
  }
});

buildIndex.addEventListener('click', async () => {
  await startBuild(false);
});

forceIndex.addEventListener('click', async () => {
  await startBuild(true);
});

function openDrawer() {
  drawer.setAttribute('aria-hidden', 'false');
}

function closeDrawer() {
  drawer.setAttribute('aria-hidden', 'true');
  drawerTitle.textContent = '';
  drawerMeta.textContent = '';
  drawerBody.textContent = '';
}

function openSettings() {
  settings.setAttribute('aria-hidden', 'false');
  refreshSettings().catch(() => {});
}

function closeSettings() {
  settings.setAttribute('aria-hidden', 'true');
}

function normalizeBaseUrlClient(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/\/+$/, '');
  s = s.replace(/\/v1\/responses$/i, '');
  s = s.replace(/\/responses$/i, '');
  s = s.replace(/\/v1$/i, '');
  s = s.replace(/\/+$/, '');
  return s;
}

function updatePreview() {
  const normalized = normalizeBaseUrlClient(baseUrl.value);
  previewUrl.textContent = normalized ? `${normalized}/v1/responses` : '';
}

function pct(n) {
  const x = Math.max(0, Math.min(100, Math.round(n)));
  return `${x}%`;
}

async function refreshSettings() {
  const cfg = await api('/api/config');
  const openai = cfg.openai || {};
  baseUrl.value = openai.baseUrl || '';
  model.value = openai.model || '';
  timeoutMs.value = openai.timeoutMs != null ? String(openai.timeoutMs) : '';

  if (openai.hasKey) {
    apiKeysHint.textContent = `Configured keys: ${(openai.keysMasked || []).join(', ')}`;
  } else {
    apiKeysHint.textContent = 'No API key configured yet.';
  }

  updatePreview();
  await refreshIndexStatus();
}

async function refreshIndexStatus() {
  const s = await api('/api/index/status');
  const idx = s.index || {};
  const build = s.build || {};
  const openai = s.openai || {};

  cfgStatus.textContent = [
    openai.responsesURL ? `responses=${openai.responsesURL}` : null,
    openai.model ? `model=${openai.model}` : null,
    idx.needsIndex ? 'index=missing' : idx.generatedAt ? `index=${idx.generatedAt}` : 'index=ready',
    build.status ? `build=${build.status}` : null
  ]
    .filter(Boolean)
    .join('  ');

  const total = build.totalFiles || 0;
  const done = (build.processedFiles || 0) + (build.skippedFiles || 0) + (build.errorFiles || 0);
  const percent = total ? (done / total) * 100 : 0;
  progressFill.style.width = pct(percent);

  if (build.status === 'running') {
    buildStatus.textContent = `${build.message || 'Running'}  ${done}/${total}  ` +
      `processed=${build.processedFiles || 0} skipped=${build.skippedFiles || 0} errors=${build.errorFiles || 0}` +
      (build.currentFile ? `\n${build.currentFile}` : '');
  } else if (build.status === 'error') {
    buildStatus.textContent = `Build failed: ${build.lastError || ''}`;
  } else if (build.status === 'done') {
    buildStatus.textContent = 'Build complete.';
  } else {
    buildStatus.textContent = idx.needsIndex ? 'Index not built yet.' : 'Index ready.';
  }

  // Refresh topics when a build completes.
  if (lastBuildStatus === 'running' && build.status === 'done') {
    load().catch(() => {});
  }
  lastBuildStatus = build.status || null;

  if (build.status === 'running') startPolling();
  else stopPolling();
}

function startPolling() {
  if (statusPollTimer) return;
  statusPollTimer = setInterval(() => {
    refreshIndexStatus().catch(() => {});
  }, 800);
}

function stopPolling() {
  if (!statusPollTimer) return;
  clearInterval(statusPollTimer);
  statusPollTimer = null;
}

async function startBuild(force) {
  buildStatus.textContent = 'Starting...';
  try {
    await apiEx('/api/index/build', { method: 'POST', body: { force } });
    startPolling();
    // Poll once immediately.
    await refreshIndexStatus();
    // Reload topics after a short delay; ongoing polling will keep updating.
    setTimeout(() => load().catch(() => {}), 1200);
  } catch (err) {
    buildStatus.textContent = `Start failed: ${String(err && err.message ? err.message : err)}`;
  }
}

function buildTopicCard(t) {
  const badgeText = t.startTs ? fmtTime(t.startTs) : 'unknown';
  const rightBadge = t.sessionId ? t.sessionId.slice(-6) : '';
  return el(
    'div',
    {
      class: 'card',
      role: 'button',
      tabindex: '0',
      'data-id': t.id,
      onclick: () => showTopic(t.id),
      onkeydown: (e) => {
        if (e.key === 'Enter' || e.key === ' ') showTopic(t.id);
      }
    },
    [
      el('div', { class: 'pin' }),
      el('div', { class: 'card-meta' }, [
        el('span', { class: 'badge' }, [badgeText]),
        el('span', {}, [rightBadge ? `...${rightBadge}` : ''])
      ]),
      el('div', { class: 'card-title' }, [t.title || t.id]),
      el('div', { class: 'card-sub' }, [t.summary || t.sessionRelPath || ''])
    ]
  );
}

function renderDays(days) {
  daysRoot.textContent = '';
  if (!days.length) {
    daysRoot.appendChild(el('div', { class: 'mono' }, ['No topics found.']));
    return;
  }

  for (const d of days) {
    const head = el('div', { class: 'day-head' }, [
      el('div', { class: 'day-date' }, [d.date || 'unknown']),
      el('div', { class: 'day-count' }, [`topics=${d.count ?? (d.topics || []).length}`])
    ]);

    const track = el('div', { class: 'row-track' }, []);
    for (const t of d.topics || []) track.appendChild(buildTopicCard(t));

    const block = el('section', { class: 'day' }, [head, track]);
    daysRoot.appendChild(block);
  }
}

function renderItem(item) {
  const ts = fmtTs(item.ts);
  if (item.kind === 'message') {
    const role = item.role || 'unknown';
    return el('div', { class: 'item' }, [
      el('div', { class: 'item-head' }, [
        el('span', { class: `role ${role}` }, [role]),
        el('span', {}, [ts])
      ]),
      el('div', { class: 'item-body' }, [item.text || ''])
    ]);
  }
  if (item.kind === 'tool_call') {
    return el('div', { class: 'item' }, [
      el('div', { class: 'item-head' }, [
        el('span', { class: 'role assistant' }, ['tool_call']),
        el('span', {}, [ts])
      ]),
      el('div', { class: 'item-body mono' }, [
        `${item.name || 'unknown'}(${item.call_id || ''})\n${item.arguments || ''}`
      ])
    ]);
  }
  if (item.kind === 'tool_output') {
    return el('div', { class: 'item' }, [
      el('div', { class: 'item-head' }, [
        el('span', { class: 'role assistant' }, ['tool_output']),
        el('span', {}, [ts])
      ]),
      el('div', { class: 'item-body mono' }, [`${item.call_id || ''}\n${item.output || ''}`])
    ]);
  }
  return null;
}

async function showTopic(id) {
  openDrawer();
  drawerTitle.textContent = 'Loading...';
  drawerMeta.textContent = '';
  drawerBody.textContent = '';

  try {
    const detail = await api(`/api/topics/${id}`);
    const topic = detail.topic || {};
    const session = detail.session || {};
    const meta = session.meta || {};
    drawerTitle.textContent = topic.title || id;
    drawerMeta.textContent = [
      topic.date ? `date=${topic.date}` : null,
      topic.startTs ? `start=${topic.startTs}` : null,
      topic.endTs ? `end=${topic.endTs}` : null,
      meta.cwd ? `cwd=${meta.cwd}` : null,
      meta.cli_version ? `cli=${meta.cli_version}` : null,
      topic.sessionRelPath ? `file=${topic.sessionRelPath}` : null
    ]
      .filter(Boolean)
      .join('  ');

    const frag = document.createDocumentFragment();
    for (const item of detail.items || []) {
      const node = renderItem(item);
      if (node) frag.appendChild(node);
    }
    drawerBody.appendChild(frag);
  } catch (err) {
    drawerTitle.textContent = 'Error';
    drawerBody.textContent = String(err && err.message ? err.message : err);
  }
}

async function load() {
  const qs = new URLSearchParams();
  const qv = q.value.trim();
  const dv = date.value.trim();
  if (qv) qs.set('q', qv);
  if (dv) qs.set('date', dv);
  qs.set('limit', '800');
  const data = await api(`/api/topics?${qs.toString()}`);

  if (data.needsIndex) {
    daysRoot.textContent = '';
    daysRoot.appendChild(
      el('div', { class: 'mono' }, [
        'Topics index not built. Click Settings -> configure gateway -> Build Index.'
      ])
    );
    return;
  }

  renderDays(data.days || []);
}

refreshSettings().catch(() => {
  cfgStatus.textContent = 'Failed to load config.';
});

load().catch((err) => {
  daysRoot.textContent = `Failed to load: ${String(err && err.message ? err.message : err)}`;
});
