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
    el('button', { class: 'card episode', title: r.description, onclick: () => play(r.path, `${r.show} — ${episodeLabel(r)}`) },
      el('img', { src: r.image ? `images/${r.image}` : '', alt: '', loading: 'lazy' }),
      el('div', { class: 'meta' },
        el('div', { class: 'title' }, r.show, r.state === 'recording' ? el('span', { class: 'badge' }, 'REC') : null),
        el('div', { class: 'sub' }, [episodeLabel(r), formatDuration(r.duration), r.channel].filter(Boolean).join(' · ')),
      ),
    ))));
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
}

for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => showView(tab.dataset.view));
}

if (location.hash === '#recordings') showView('recordings');

$('#search').addEventListener('input', renderRecordings);

async function init() {
  showMessage('Loading…');
  loadStatus();
  setInterval(loadStatus, 30000);
  try {
    await Promise.all([loadChannels(), loadRecordings()]);
    loadGuide();
    setInterval(loadGuide, 60000);
    showMessage('');
  } catch (e) {
    showMessage(`Couldn't reach the Tablo: ${e.message}`);
  }
}

init();
