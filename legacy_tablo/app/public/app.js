const $ = (sel) => document.querySelector(sel);
const video = $('#video');
let hls = null;
let session = null;
let keepaliveTimer = null;
let recordings = [];

async function api(path, body) {
  const res = await fetch(`api/${path}`, body ? { method: 'POST', body: JSON.stringify(body) } : undefined);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
}

function showMessage(text) {
  $('#message').textContent = text || '';
}

function gb(bytes) {
  return `${(bytes / 1e9).toFixed(0)} GB`;
}

function formatDate(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function formatDuration(seconds) {
  if (!seconds) return '';
  const m = Math.round(seconds / 60);
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}

async function loadStatus() {
  try {
    const s = await api('status');
    const busy = s.tuners.filter((t) => t.in_use).length;
    const drive = s.drives[0];
    $('#status').replaceChildren(
      el('span', { class: busy ? 'busy' : '' }, `Tuners ${busy}/${s.tuners.length} in use`),
      drive ? el('span', {}, `${gb(drive.free)} free of ${gb(drive.size)}`) : null,
    );
  } catch (e) {
    $('#status').textContent = `Tablo unreachable: ${e.message}`;
  }
}

async function loadQuality() {
  const select = $('#quality');
  try {
    const { current, options } = await api('quality');
    if (!options.length) return;
    select.replaceChildren(...options.map((o) => el('option', { value: o.path }, o.name)));
    select.value = current;
    select.disabled = false;
  } catch {
    select.closest('label').hidden = true;
  }
}

function qualityNote(text, isError = false) {
  const note = $('#quality-note');
  note.textContent = text;
  note.classList.toggle('error', isError);
  note.hidden = !text;
}

async function changeQuality() {
  const select = $('#quality');
  select.disabled = true;
  try {
    const { current } = await api('quality', { quality: select.value });
    select.value = current;
    qualityNote(`✓ Live TV quality set to ${select.selectedOptions[0].textContent}. It takes effect the next time you start a live channel; a stream that's already playing keeps its old quality.`);
  } catch (e) {
    await loadQuality();
    qualityNote(`Couldn't change the quality: ${e.message}`, true);
  }
  select.disabled = false;
}

let channels = [];
let nowNext = {};

function formatTime(ms) {
  return new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function programLine(a) {
  return a.episode ? `${a.title}: ${a.episode}` : a.title;
}

function renderChannels() {
  const now = Date.now();
  $('#channels').replaceChildren(...channels.map((c) => {
    const g = nowNext[c.path] || {};
    const current = g.now && g.now.end > now ? g.now : null;
    const next = current ? g.next : g.now || g.next;
    const label = `${c.major}.${c.minor} ${c.call_sign}${current ? ` — ${current.title}` : ''}`;
    return el('button', { class: 'card channel', onclick: () => play(c.path, label) },
      el('div', { class: 'head' },
        el('span', { class: 'num' }, `${c.major}.${c.minor}`),
        el('span', { class: 'name' }, [c.call_sign, c.network && c.network !== 'None' && c.network.toLowerCase() !== c.call_sign.toLowerCase() ? c.network : ''].filter(Boolean).join(' · ')),
      ),
      current ? el('div', { class: 'now', title: programLine(current) }, programLine(current)) : null,
      current ? el('div', { class: 'progress' }, el('span', { style: `width:${Math.min(100, ((now - current.start) / (current.end - current.start)) * 100).toFixed(1)}%` })) : null,
      next ? el('div', { class: 'next', title: programLine(next) }, `${formatTime(next.start)} ${next.title}`) : null,
    );
  }));
}

async function loadChannels() {
  channels = await api('channels');
  renderChannels();
}

async function loadGuide() {
  try {
    nowNext = await api('guide/now');
    renderChannels();
  } catch {}
}

const SLOT_MS = 30 * 60e3;
const SLOT_PX = 180;
const LABEL_PX = 130;
const GRID_HOURS = 12;
let guideGrid = null;
let guideGridAt = 0;

function px(ms) {
  return (ms / SLOT_MS) * SLOT_PX;
}

function channelLabel(c) {
  return `${c.major}.${c.minor} ${c.call_sign}`;
}

function recordStatus(a) {
  if (a.state === 'scheduled') return 'Scheduled to record';
  if (a.state === 'conflict') return 'Recording conflict: both tuners are busy';
  if (a.state === 'skipped') return a.skip === 'duplicate' ? "Won't record: already recorded" : `Won't record${a.skip ? ` (${a.skip.replace(/_/g, ' ')})` : ''}`;
  return '';
}

function applySchedule(airings) {
  for (const list of Object.values(guideGrid || {})) {
    for (const a of list) if (airings[a.path]) Object.assign(a, airings[a.path]);
  }
  renderGuideGrid();
}

async function changeSchedule(c, a, body, buttons) {
  buttons.forEach((b) => (b.disabled = true));
  try {
    const result = await api('schedule', body);
    applySchedule(result.airings);
    showDetail(c, a, result.rule);
  } catch (e) {
    buttons.forEach((b) => (b.disabled = false));
    $('#guide-detail .detail-error').textContent = `Couldn't change the recording: ${e.message}`;
  }
}

function recordButtons(c, a, rule) {
  if (a.end <= Date.now() || !a.path) return null;
  const buttons = [];
  const add = (label, body, active) => {
    const b = el('button', { class: active ? 'primary' : '', onclick: () => changeSchedule(c, a, body, buttons) }, label);
    buttons.push(b);
    return b;
  };
  const episode = add(a.scheduled ? 'Cancel recording' : 'Record', { path: a.path, record: !a.scheduled }, false);
  if (!a.series_path) return el('div', { class: 'record-actions' }, episode);
  const series = el('div', { class: 'segmented', role: 'group', 'aria-label': 'Record series' },
    el('span', { class: 'seg-label' }, 'Series'),
    ...[['none', 'Off'], ['new', 'New'], ['all', 'All']].map(([value, label]) =>
      add(label, { series: a.series_path, rule: value }, rule === value)));
  if (rule === undefined) {
    series.querySelectorAll('button').forEach((b) => (b.disabled = true));
    api(`schedule?series=${encodeURIComponent(a.series_path)}`).then(
      (r) => showDetail(c, a, r.rule),
      () => series.querySelectorAll('button').forEach((b) => (b.disabled = false)),
    );
  }
  return el('div', { class: 'record-actions' }, episode, series);
}

function showDetail(c, a, rule) {
  const detail = $('#guide-detail');
  const onNow = a.start <= Date.now() && Date.now() < a.end;
  detail.replaceChildren(
    el('div', { class: 'detail-head' },
      el('div', {},
        el('div', { class: 'detail-title' }, a.title),
        el('div', { class: 'detail-sub' }, [a.episode, `${formatTime(a.start)} – ${formatTime(a.end)}`, channelLabel(c)].filter(Boolean).join(' · ')),
        recordStatus(a) ? el('div', { class: `detail-rec ${a.state}` }, a.scheduled ? el('span', { class: 'rec-dot' }) : null, recordStatus(a)) : null,
      ),
      el('div', { class: 'detail-actions' },
        onNow ? el('button', { class: 'primary', onclick: () => play(c.path, `${channelLabel(c)} — ${a.title}`) }, 'Watch') : null,
        el('button', { onclick: () => (detail.hidden = true), 'aria-label': 'Close details' }, '✕'),
      ),
    ),
    recordButtons(c, a, rule),
    el('div', { class: 'detail-error' }),
    a.description ? el('p', {}, a.description) : null,
  );
  detail.hidden = false;
}

function renderGuideGrid() {
  if (!guideGrid) return;
  const now = Date.now();
  const from = Math.floor(now / SLOT_MS) * SLOT_MS;
  const to = from + GRID_HOURS * 3600e3;
  const width = px(to - from);

  const header = el('div', { class: 'g-header', style: `width:${LABEL_PX + width}px` },
    el('div', { class: 'g-corner', style: `width:${LABEL_PX}px` }),
    ...Array.from({ length: (to - from) / SLOT_MS }, (_, i) =>
      el('div', { class: 'g-time', style: `left:${LABEL_PX + i * SLOT_PX}px;width:${SLOT_PX}px` }, formatTime(from + i * SLOT_MS))));

  const rows = channels.map((c) => {
    const programs = (guideGrid[c.path] || []).filter((a) => a.end > from && a.start < to);
    return el('div', { class: 'g-row', style: `width:${LABEL_PX + width}px` },
      el('button', { class: 'g-label', style: `width:${LABEL_PX}px`, onclick: () => play(c.path, channelLabel(c)) },
        el('span', { class: 'num' }, `${c.major}.${c.minor}`), el('span', { class: 'name' }, c.call_sign)),
      el('div', { class: 'g-track', style: `width:${width}px` }, ...programs.map((a) => {
        const start = Math.max(a.start, from);
        const end = Math.min(a.end, to);
        const onNow = a.start <= now && now < a.end;
        return el('button', {
          class: `g-prog${onNow ? ' on-now' : ''}${a.end <= now ? ' past' : ''}`,
          style: `left:${px(start - from)}px;width:${Math.max(px(end - start) - 3, 6)}px`,
          title: `${a.title}${a.episode ? `: ${a.episode}` : ''}\n${formatTime(a.start)} – ${formatTime(a.end)}`,
          onclick: () => (onNow ? play(c.path, `${channelLabel(c)} — ${a.title}`) : showDetail(c, a)),
        },
          el('span', { class: 'g-title' }, a.scheduled ? el('span', { class: 'rec-dot', title: 'Scheduled to record' }) : null, a.title),
          a.episode ? el('span', { class: 'g-ep' }, a.episode) : null);
      })));
  });

  const nowLine = el('div', { class: 'g-now', style: `left:${LABEL_PX + px(now - from)}px` });
  const scroller = $('#guide-grid');
  const { scrollLeft, scrollTop } = scroller;
  scroller.replaceChildren(el('div', { class: 'g-inner', style: `width:${LABEL_PX + width}px` }, header, ...rows, nowLine));
  scroller.scrollLeft = scrollLeft;
  scroller.scrollTop = scrollTop;
}

async function loadGuideGrid() {
  if (guideGrid && Date.now() - guideGridAt < 5 * 60e3) return renderGuideGrid();
  if (!guideGrid) $('#guide-grid').replaceChildren(el('p', { class: 'message' }, 'Loading guide…'));
  try {
    guideGrid = await api(`guide?hours=${GRID_HOURS}`);
    guideGridAt = Date.now();
    renderGuideGrid();
  } catch (e) {
    $('#guide-grid').replaceChildren(el('p', { class: 'message' }, `Couldn't load the guide: ${e.message}`));
  }
}

function episodeLabel(r) {
  if (r.title) return r.title;
  return formatDate(r.datetime);
}

function renderRecordings() {
  const q = $('#search').value.trim().toLowerCase();
  const filtered = recordings.filter((r) => !q || `${r.show} ${r.title} ${r.description}`.toLowerCase().includes(q));
  if (!filtered.length) {
    $('#shows').replaceChildren(el('p', { class: 'message' }, q ? 'No recordings match.' : 'No recordings yet.'));
    return;
  }
  $('#shows').replaceChildren(el('div', { class: 'grid episodes' }, ...filtered.map((r) =>
    el('div', { class: 'episode-wrap' },
      el('button', { class: 'card episode', title: r.description, onclick: () => play(r.path, `${r.show} — ${episodeLabel(r)}`) },
        el('img', { src: r.image ? `images/${r.image}` : '', alt: '', loading: 'lazy' }),
        el('div', { class: 'meta' },
          el('div', { class: 'title' }, r.show, r.state === 'recording' ? el('span', { class: 'badge' }, 'REC') : null),
          el('div', { class: 'sub' }, [episodeLabel(r), formatDuration(r.duration), r.channel].filter(Boolean).join(' · ')),
        ),
      ),
      deleteButton(r),
    ))));
}

function deleteButton(r) {
  const label = `${r.show} — ${episodeLabel(r)}`;
  const button = el('button', { class: 'delete', title: `Delete ${label}`, 'aria-label': `Delete ${label}` }, '🗑');
  let armed = null;
  button.addEventListener('click', async () => {
    if (!armed) {
      button.classList.add('armed');
      button.textContent = 'Delete?';
      armed = setTimeout(() => {
        armed = null;
        button.classList.remove('armed');
        button.textContent = '🗑';
      }, 4000);
      return;
    }
    clearTimeout(armed);
    button.disabled = true;
    button.textContent = 'Deleting…';
    try {
      await api('delete', { path: r.path });
      recordings = recordings.filter((x) => x.path !== r.path);
      renderRecordings();
    } catch (e) {
      button.disabled = false;
      button.textContent = '🗑';
      armed = null;
      button.classList.remove('armed');
      showMessage(`Couldn't delete ${label}: ${e.message}`);
    }
  });
  return button;
}

async function loadRecordings() {
  recordings = await api('recordings');
  renderRecordings();
}

async function play(path, label) {
  stop();
  $('#now-playing').textContent = `Starting ${label}…`;
  $('#player').hidden = false;
  try {
    const { playlist, token } = await api('watch', { path });
    session = token;
    keepaliveTimer = setInterval(() => api('keepalive', { token }).catch(() => {}), 60000);
    $('#now-playing').textContent = label;
    if (!window.Hls?.isSupported()) {
      video.src = playlist;
    } else {
      hls = new Hls({ liveDurationInfinity: true });
      hls.on(Hls.Events.ERROR, (_, d) => {
        if (d.fatal) $('#now-playing').textContent = `${label} — playback error (${d.details})`;
      });
      hls.loadSource(playlist);
      hls.attachMedia(video);
    }
    await video.play().catch(() => {});
    setTimeout(loadStatus, 1500);
  } catch (e) {
    $('#now-playing').textContent = `Couldn't play ${label}: ${e.message}`;
  }
}

function stop() {
  clearInterval(keepaliveTimer);
  if (session) {
    navigator.sendBeacon('api/stop', JSON.stringify({ token: session }));
    session = null;
  }
  if (hls) {
    hls.destroy();
    hls = null;
  }
  video.pause();
  video.removeAttribute('src');
  video.load();
}

$('#close-player').addEventListener('click', () => {
  stop();
  $('#player').hidden = true;
  setTimeout(loadStatus, 1500);
});

window.addEventListener('pagehide', stop);

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#player').hidden) $('#close-player').click();
});

function showView(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === name));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === name));
  history.replaceState(null, '', `#${name}`);
  if (name === 'guide') loadGuideGrid();
}

for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => showView(tab.dataset.view));
}

if (['#recordings', '#guide'].includes(location.hash)) showView(location.hash.slice(1));

$('#search').addEventListener('input', renderRecordings);

const RETRY_MS = 10000;

async function loadAll() {
  try {
    await Promise.all([loadChannels(), loadRecordings()]);
  } catch (e) {
    // Keep trying, so the page fills in on its own once the Tablo is back.
    showMessage(`Couldn't reach the Tablo: ${e.message}. Trying again…`);
    setTimeout(loadAll, RETRY_MS);
    return;
  }
  showMessage('');
  loadStatus();
  loadQuality();
  renderGuideGrid();
  loadGuide();
  if ($('#guide').classList.contains('active')) loadGuideGrid();
  setInterval(() => {
    loadGuide();
    if ($('#guide').classList.contains('active')) loadGuideGrid();
  }, 60000);
}

function init() {
  $('#quality').addEventListener('change', changeQuality);
  showMessage('Loading…');
  loadStatus();
  setInterval(loadStatus, 30000);
  loadAll();
}

init();
