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
  const res = await fetch(path, { headers: { 'accept': 'application/json' } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

const daysRoot = document.getElementById('days');
const drawer = document.getElementById('drawer');
const drawerTitle = document.getElementById('drawerTitle');
const drawerMeta = document.getElementById('drawerMeta');
const drawerBody = document.getElementById('drawerBody');

const q = document.getElementById('q');
const date = document.getElementById('date');

document.getElementById('refresh').addEventListener('click', () => load());
document.getElementById('close').addEventListener('click', () => closeDrawer());
drawer.addEventListener('click', (e) => {
  if (e.target === drawer) closeDrawer();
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
        el('span', {}, [rightBadge ? `…${rightBadge}` : ''])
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
  drawerTitle.textContent = 'Loading…';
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
  renderDays(data.days || []);
}

load().catch((err) => {
  daysRoot.textContent = `Failed to load: ${String(err && err.message ? err.message : err)}`;
});
