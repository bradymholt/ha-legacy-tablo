import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(here, 'public');

function loadOptions() {
  try {
    return JSON.parse(fs.readFileSync('/data/options.json', 'utf8'));
  } catch {
    return {};
  }
}

const options = loadOptions();
const TABLO_HOST = process.env.TABLO_HOST || options.tablo_host || '';
const PORT = Number(process.env.PORT || 8099);
const API_PORT = 8885;
const USER_AGENT = 'Tablo-HA-Addon/1.0';

let tabloHost = TABLO_HOST;
let hostVerified = false;
let resolving = null;
let lastFailedResolve = 0;

async function isTablo(host) {
  try {
    const res = await fetch(`http://${host}:${API_PORT}/server/info`, {
      headers: { 'user-agent': USER_AGENT },
      signal: AbortSignal.timeout(3000),
    });
    return Boolean((await res.json()).server_id);
  } catch {
    return false;
  }
}

async function lookupHosts() {
  try {
    const res = await fetch('https://api.tablotv.com/assocserver/getipinfo/', { signal: AbortSignal.timeout(10000) });
    const body = await res.json();
    return (body.cpes || []).map((cpe) => cpe.private_ip).filter(Boolean);
  } catch {
    return [];
  }
}

async function resolveHost() {
  if (tabloHost && (await isTablo(tabloHost))) return tabloHost;
  for (const candidate of await lookupHosts()) {
    if (candidate !== tabloHost && (await isTablo(candidate))) {
      console.log(`Found the Tablo at ${candidate}${tabloHost ? ` (was ${tabloHost})` : ''}`);
      tabloHost = candidate;
      return tabloHost;
    }
  }
  throw new Error(
    tabloHost
      ? `No Tablo at ${tabloHost}, and it couldn't be found on the network`
      : 'No Tablo found. Set tablo_host in the add-on options.',
  );
}

async function discoverHost() {
  if (hostVerified) return tabloHost;
  if (!resolving) {
    if (Date.now() - lastFailedResolve < 30000) throw new Error(`Tablo unreachable at ${tabloHost || 'unknown address'}`);
    resolving = resolveHost()
      .then((host) => {
        hostVerified = true;
        return host;
      })
      .catch((err) => {
        lastFailedResolve = Date.now();
        throw err;
      })
      .finally(() => {
        resolving = null;
      });
  }
  return resolving;
}

function hostFailed() {
  hostVerified = false;
}

// Settings changes need a registered client. The Tablo app registers once: it gets a
// short-lived token from Tablo's cloud (only issued from the Tablo's own network), opens
// a WAMP v1 websocket on port 8887, connects as a guest with that token and calls
// clients/register. After that, `Authorization: tablo-w:<clientID>` is all a request needs.
const CLIENT_FILE = process.env.TABLO_CLIENT_FILE || '/data/tablo_client.json';
const WAMP = 'http://api.slipstream.nuvyyo.com/';
let registering = null;

function savedClient(serverId) {
  try {
    const saved = JSON.parse(fs.readFileSync(CLIENT_FILE, 'utf8'));
    return saved.serverId === serverId ? saved.clientID : null;
  } catch {
    return null;
  }
}

function wampCalls(host, calls) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${host}:8887/`, ['slipstream']);
    const timer = setTimeout(() => finish(new Error('Timed out registering with the Tablo')), 30000);
    const results = [];
    function finish(err) {
      clearTimeout(timer);
      ws.close();
      err ? reject(err) : resolve(results);
    }
    function next() {
      const i = results.length;
      if (i === calls.length) return finish();
      ws.send(JSON.stringify([2, `c${i}`, WAMP + calls[i][0], calls[i][1]]));
    }
    ws.onerror = () => finish(new Error("Couldn't open a connection to the Tablo on port 8887"));
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg[0] === 0) return next();
      if (msg[0] === 4) return finish(new Error(`Tablo refused ${calls[results.length][0]}: ${msg[3] || msg[2]}`));
      if (msg[0] === 3) {
        results.push(msg[2]);
        next();
      }
    };
  });
}

async function registerClient(host, serverId) {
  const res = await fetch('https://api.tablotv.com/assocserver/getiptoken/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sid: serverId, buildnum: 0 }),
    signal: AbortSignal.timeout(10000),
  });
  const { token, date } = await res.json();
  if (!token) throw new Error("Tablo's cloud service didn't issue a local access token");
  const deviceName = 'Home Assistant Legacy Tablo';
  const connect = { localToken: token, localTokenDate: date, clientBuild: 0, clientVersion: 'ha-legacy-tablo', clientType: 'html5', deviceName, smartSyncVersion: 1 };
  const [, reg] = await wampCalls(host, [
    ['session/connect', { ...connect, guest: true }],
    ['clients/register', { deviceName, deviceID: `ha-legacy-tablo-${serverId}`, smartSyncVersion: 1 }],
  ]);
  if (!reg?.clientID) throw new Error("The Tablo didn't return a client ID");
  // A new client isn't accepted until it has connected once as itself, in a fresh session.
  await wampCalls(host, [['session/connect', { ...connect, guest: false, clientID: String(reg.clientID) }]]);
  fs.writeFileSync(CLIENT_FILE, JSON.stringify({ serverId, clientID: reg.clientID }));
  console.log('Registered with the Tablo for settings changes');
  return reg.clientID;
}

async function clientId(host, { renew = false } = {}) {
  const info = await tablo('/server/info');
  if (!renew) {
    const saved = savedClient(info.server_id);
    if (saved) return saved;
  }
  registering ||= registerClient(host, info.server_id).finally(() => {
    registering = null;
  });
  return registering;
}

async function tablo(pathname, { method = 'GET', body, auth = false, renewed = false } = {}) {
  const host = await discoverHost();
  const authorization = auth ? { authorization: `tablo-w:${await clientId(host, { renew: renewed })}` } : {};
  let res;
  try {
    res = await fetch(`http://${host}:${API_PORT}${pathname}`, {
      method,
      headers: { 'user-agent': USER_AGENT, ...authorization, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
  } catch (err) {
    hostFailed();
    throw err;
  }
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (res.status === 401 && auth && !renewed) {
    // The saved client may have been removed from the Tablo; register again once.
    return tablo(pathname, { method, body, auth, renewed: true });
  }
  if (!res.ok) {
    const err = new Error(data?.error?.description || `Tablo returned ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const objectCache = new Map();

async function batch(paths, { fresh = () => false } = {}) {
  const missing = paths.filter((p) => !objectCache.has(p) || fresh(objectCache.get(p)));
  for (let i = 0; i < missing.length; i += 50) {
    const chunk = missing.slice(i, i + 50);
    const result = await tablo('/batch', { method: 'POST', body: chunk });
    for (const [p, obj] of Object.entries(result)) objectCache.set(p, { obj, at: Date.now() });
  }
  return paths.map((p) => objectCache.get(p)?.obj).filter(Boolean);
}

const olderThan = (ms) => (entry) => Date.now() - entry.at > ms;

async function channels() {
  const paths = await tablo('/guide/channels');
  const list = await batch(paths, { fresh: olderThan(6 * 3600e3) });
  return list
    .map((c) => ({ path: c.path, ...c.channel }))
    .sort((a, b) => a.major - b.major || a.minor - b.minor);
}

async function recordings() {
  const paths = await tablo('/recordings/airings');
  const unfinished = (entry) => entry.obj.video_details?.state !== 'finished' || olderThan(3600e3)(entry);
  const airings = await batch(paths, { fresh: unfinished });
  const seriesPaths = [...new Set(airings.map((a) => a.series_path).filter(Boolean))];
  const series = new Map((await batch(seriesPaths, { fresh: olderThan(24 * 3600e3) })).map((s) => [s.path, s]));
  return airings.map((a) => {
    const s = series.get(a.series_path);
    const d = a.airing_details || {};
    return {
      path: a.path,
      series_path: a.series_path,
      show: d.show_title || s?.series?.title || a.movie_airing?.title || 'Untitled',
      title: a.episode?.title || '',
      season: a.episode?.season_number,
      number: a.episode?.number,
      description: a.episode?.description || s?.series?.description || '',
      datetime: d.datetime,
      duration: a.video_details?.duration ?? d.duration,
      size: a.video_details?.size,
      state: a.video_details?.state,
      channel: d.channel?.channel ? `${d.channel.channel.major}.${d.channel.channel.minor} ${d.channel.channel.call_sign}` : '',
      image: a.snapshot_image?.image_id || s?.series?.thumbnail_image?.image_id || null,
      cover: s?.series?.thumbnail_image?.image_id || null,
    };
  }).sort((a, b) => (b.datetime || '').localeCompare(a.datetime || ''));
}

const GUIDE_HORIZON_MS = 24 * 3600e3;
const GUIDE_MAX_AGE_MS = 30 * 60e3;
let guide = { at: 0, byChannel: new Map() };
let guideLoading = null;

async function refreshGuide() {
  const paths = await tablo('/guide/airings');
  const horizon = Date.now() + GUIDE_HORIZON_MS;
  const byChannel = new Map();
  for (let i = 0; i < paths.length; i += 50) {
    const result = await tablo('/batch', { method: 'POST', body: paths.slice(i, i + 50) });
    let latest = 0;
    for (const a of Object.values(result)) {
      const d = a.airing_details;
      if (!d?.datetime || !d.channel_path) continue;
      const start = Date.parse(d.datetime);
      latest = Math.max(latest, start);
      if (!byChannel.has(d.channel_path)) byChannel.set(d.channel_path, []);
      byChannel.get(d.channel_path).push({
        path: a.path,
        series_path: a.series_path || null,
        ...scheduleState(a),
        title: d.show_title || a.movie_airing?.title || 'Untitled',
        episode: a.episode?.title && a.episode.title !== 'None' ? a.episode.title : '',
        description: a.episode?.description || a.movie_airing?.description || a.event?.description || '',
        start,
        end: start + (d.duration || 0) * 1000,
      });
    }
    if (latest > horizon) break;
  }
  for (const list of byChannel.values()) list.sort((x, y) => x.start - y.start);
  guide = { at: Date.now(), byChannel };
}

function scheduleState(a) {
  const state = a.schedule?.state || 'none';
  const skip = a.schedule?.skip_reason;
  return { scheduled: state === 'scheduled', state, skip: skip && skip !== 'none' ? skip : null };
}

const RECORDABLE = /^\/guide\/(series\/episodes|movies\/airings|sports\/events)\/\d+$/;
const SERIES = /^\/guide\/series\/\d+$/;
const RULES = ['all', 'new', 'none'];

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

function cachedAirings(match) {
  return [...guide.byChannel.values()].flat().filter(match);
}

async function refreshScheduled(entries) {
  const out = {};
  for (let i = 0; i < entries.length; i += 50) {
    const result = await tablo('/batch', { method: 'POST', body: entries.slice(i, i + 50).map((e) => e.path) });
    for (const e of entries.slice(i, i + 50)) {
      if (!result[e.path]) continue;
      Object.assign(e, scheduleState(result[e.path]));
      out[e.path] = { scheduled: e.scheduled, state: e.state, skip: e.skip };
    }
  }
  return out;
}

async function seriesRule(seriesPath) {
  if (!SERIES.test(seriesPath || '')) throw badRequest('Not a series');
  const s = await tablo(seriesPath);
  return { rule: s.schedule_rule || s.schedule?.rule || 'none' };
}

async function schedule({ path: airingPath, record, series, rule }) {
  if (series) {
    if (!SERIES.test(series) || !RULES.includes(rule)) throw badRequest('Invalid series rule');
    await tablo(series, { method: 'PATCH', body: { schedule: rule } });
    return { rule, airings: await refreshScheduled(cachedAirings((e) => e.series_path === series)) };
  }
  if (!RECORDABLE.test(airingPath || '')) throw badRequest('Not something that can be recorded');
  await tablo(airingPath, { method: 'PATCH', body: { scheduled: Boolean(record) } });
  const entries = cachedAirings((e) => e.path === airingPath);
  if (!entries.length) entries.push({ path: airingPath });
  return { airings: await refreshScheduled(entries) };
}

async function nowNext() {
  if (Date.now() - guide.at > GUIDE_MAX_AGE_MS) {
    guideLoading ??= refreshGuide().finally(() => (guideLoading = null));
    if (!guide.at) await guideLoading;
  }
  const now = Date.now();
  const out = {};
  for (const [channel, list] of guide.byChannel) {
    const upcoming = list.filter((a) => a.end > now);
    const current = upcoming[0]?.start <= now ? upcoming.shift() : null;
    out[channel] = { now: current, next: upcoming[0] || null };
  }
  return out;
}

async function guideGrid(hours) {
  await nowNext();
  const from = Date.now() - 30 * 60e3;
  const to = Date.now() + Math.min(Math.max(hours, 1), 24) * 3600e3;
  const out = {};
  for (const [channel, list] of guide.byChannel) {
    out[channel] = list.filter((a) => a.end > from && a.start < to);
  }
  return out;
}

async function status() {
  const [info, tuners, drives] = await Promise.all([
    tablo('/server/info'),
    tablo('/server/tuners'),
    tablo('/server/harddrives'),
  ]);
  const count = info.model?.tuners || tuners.length;
  return {
    name: info.model?.name,
    version: info.version,
    host: tabloHost,
    tuners: tuners.slice(0, count),
    drives: drives.map((d) => ({ name: d.name, size: d.size, usage: d.usage, free: d.free })),
  };
}

const QUALITY = /^\/settings\/recording_qualities\/\d+$/;

async function liveQuality() {
  const [info, list] = await Promise.all([tablo('/settings/info'), tablo('/settings/recording_qualities/live')]);
  const paths = Array.isArray(list) ? list : [];
  const options = (await batch(paths, { fresh: olderThan(6 * 3600e3) }))
    .map((o) => ({ path: o.path, name: o.recording_quality?.name || o.name, available: o.recording_quality?.available ?? o.available ?? true }))
    .filter((o) => o.name && o.available !== false);
  return { current: info.livetv_quality, options };
}

async function setLiveQuality(quality) {
  if (!QUALITY.test(quality || '')) {
    const err = new Error('Not a quality setting');
    err.status = 400;
    throw err;
  }
  await tablo('/settings/info', { method: 'PATCH', body: { livetv_quality: quality }, auth: true });
  return liveQuality();
}

const WATCHABLE = /^\/(guide\/channels|recordings\/series\/episodes|recordings\/movies\/airings|recordings\/sports\/events|recordings\/programs)\/\d+$/;

async function watch(target) {
  if (!WATCHABLE.test(target)) {
    const err = new Error('Not something that can be played');
    err.status = 400;
    throw err;
  }
  const res = await tablo(`${target}/watch`, { method: 'POST' });
  const url = new URL(res.playlist_url);
  return {
    playlist: `stream${url.pathname.replace(/^\/stream/, '')}${url.search}`,
    token: res.token,
    keepalive: res.keepalive,
  };
}

const DELETABLE = /^\/recordings\/(series\/episodes|movies\/airings|sports\/events|programs)\/\d+$/;

async function deleteRecording(recordingPath) {
  if (!DELETABLE.test(recordingPath || '')) {
    const err = new Error('Not a recording');
    err.status = 400;
    throw err;
  }
  await tablo(recordingPath, { method: 'DELETE' });
  objectCache.delete(recordingPath);
  return {};
}

const TOKEN = /^[0-9a-f-]{36}$/i;

async function session(token, action) {
  if (!TOKEN.test(token || '')) {
    const err = new Error('Invalid session');
    err.status = 400;
    throw err;
  }
  if (action === 'keepalive') return tablo(`/player/sessions/${token}/keepalive`, { method: 'POST' });
  await tablo(`/player/sessions/${token}`, { method: 'DELETE' }).catch(() => {});
  return {};
}

function rewritePlaylist(text) {
  return text
    .split('\n')
    .map((line) => {
      if (line.startsWith('/stream/')) return line.slice('/stream/'.length);
      return line.replace(/URI="\/stream\//g, 'URI="');
    })
    .join('\n');
}

function proxyStream(req, res, upstreamPath) {
  const headers = { 'user-agent': USER_AGENT };
  if (req.headers.range) headers.range = req.headers.range;
  const isPlaylist = upstreamPath.split('?')[0].endsWith('.m3u8');
  discoverHost().then((host) => {
    const up = http.request({ host, port: 80, path: upstreamPath, method: 'GET', headers }, (upRes) => {
      if (isPlaylist && upRes.statusCode === 200) {
        let body = '';
        upRes.setEncoding('utf8');
        upRes.on('data', (c) => (body += c));
        upRes.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store' });
          res.end(rewritePlaylist(body));
        });
        return;
      }
      const out = { 'cache-control': 'no-store' };
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
        if (upRes.headers[h]) out[h] = upRes.headers[h];
      }
      res.writeHead(upRes.statusCode, out);
      upRes.pipe(res);
    });
    let clientGone = false;
    up.on('error', (e) => {
      if (!clientGone) hostFailed();
      if (!res.headersSent) res.writeHead(502);
      res.end(String(e.message));
    });
    req.on('close', () => {
      clientGone = true;
      up.destroy();
    });
    up.end();
  }, (e) => {
    res.writeHead(502);
    res.end(String(e.message));
  });
}

function proxyImage(res, id) {
  discoverHost().then((host) => {
    http.get({ host, port: API_PORT, path: `/images/${id}`, headers: { 'user-agent': USER_AGENT } }, (upRes) => {
      res.writeHead(upRes.statusCode, {
        'content-type': upRes.headers['content-type'] || 'image/jpeg',
        'cache-control': upRes.statusCode === 200 ? 'public, max-age=86400' : 'no-store',
      });
      upRes.pipe(res);
    }).on('error', () => {
      hostFailed();
      res.writeHead(502);
      res.end();
    });
  }, () => {
    res.writeHead(502);
    res.end();
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function serveStatic(res, pathname) {
  const file = path.join(PUBLIC, pathname === '/' ? 'index.html' : pathname);
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body ? JSON.parse(body) : {};
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  const p = url.pathname;
  try {
    if (p.startsWith('/stream/')) return proxyStream(req, res, p + url.search);
    if (p.startsWith('/images/')) return proxyImage(res, p.slice('/images/'.length).replace(/\D/g, ''));
    if (p === '/api/status') return sendJson(res, 200, await status());
    if (p === '/api/quality' && req.method === 'POST') return sendJson(res, 200, await setLiveQuality((await readBody(req)).quality));
    if (p === '/api/quality') return sendJson(res, 200, await liveQuality());
    if (p === '/api/channels') return sendJson(res, 200, await channels());
    if (p === '/api/recordings') return sendJson(res, 200, await recordings());
    if (p === '/api/guide/now') return sendJson(res, 200, await nowNext());
    if (p === '/api/guide') return sendJson(res, 200, await guideGrid(Number(url.searchParams.get('hours')) || 12));
    if (p === '/api/schedule' && req.method === 'POST') return sendJson(res, 200, await schedule(await readBody(req)));
    if (p === '/api/schedule') return sendJson(res, 200, await seriesRule(url.searchParams.get('series')));
    if (p === '/api/delete' && req.method === 'POST') return sendJson(res, 200, await deleteRecording((await readBody(req)).path));
    if (p === '/api/watch' && req.method === 'POST') return sendJson(res, 200, await watch((await readBody(req)).path));
    if (p === '/api/keepalive' && req.method === 'POST') return sendJson(res, 200, await session((await readBody(req)).token, 'keepalive'));
    if (p === '/api/stop' && req.method === 'POST') return sendJson(res, 200, await session((await readBody(req)).token, 'stop'));
    if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'Unknown endpoint' });
    return serveStatic(res, p);
  } catch (e) {
    return sendJson(res, e.status || 500, { error: e.message });
  }
});

server.listen(PORT, () => {
  console.log(`Tablo add-on listening on ${PORT}`);
  discoverHost().then(
    (host) => console.log(`Tablo at ${host}`),
    (err) => console.log(err.message),
  );
});
