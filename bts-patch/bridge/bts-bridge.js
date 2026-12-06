#!/usr/bin/env node
'use strict';

// HTTPS-Bridge für den BTS-Liveticker – für Hallen, aus deren Netz keine WebSocket-Verbindung
// nach draußen geht (Firewall, Proxy). Läuft auf dem BTS-Rechner:
//
//   BTS ──ws://localhost:8099/update──► Bridge ──HTTPS-POST──► Liveticker /api/bts/push
//
// BTS bleibt unverändert; dort wird als Ticker-URL nur ws://localhost:8099/update eingetragen
// (Passwort wie bisher – die Bridge reicht es an den Ticker weiter).
//
// Einstellungen (Umgebungsvariablen):
//   TICKER_URL   Adresse des Livetickers, z. B. https://btslive.example.de   (Pflicht)
//   BRIDGE_PORT  Port für BTS (Standard 8099)
//   BRIDGE_HOST  Adresse, auf der die Bridge lauscht (Standard 127.0.0.1; 0.0.0.0, wenn BTS
//                in einem Docker-Container oder auf einem anderen Rechner läuft)
//   BTS_DIR      BTS-Verzeichnis – von dort wird das Paket „ws“ geladen
//   HTTPS_PROXY  Proxy der Halle, falls nötig (z. B. http://proxy:3128); NO_PROXY wird beachtet
//
// Meldungen werden gepuffert: Ist der Ticker kurz nicht erreichbar, schickt die Bridge danach
// den letzten Gesamtstand und die seither geänderten Spielstände nach.

const http = require('http');
const https = require('https');
const tls = require('tls');
const zlib = require('zlib');
const path = require('path');

const VERSION = 'bridge-1';
const TICKER_URL = (process.env.TICKER_URL || process.argv[2] || '').replace(/\/+$/, '');
const PORT = parseInt(process.env.BRIDGE_PORT || '8099', 10);
const HOST = process.env.BRIDGE_HOST || '127.0.0.1';
const HEARTBEAT_MS = 20000;

function log(...a) { console.log(new Date().toISOString().slice(11, 19), ...a); }

if (!/^https?:\/\/[^/]+/.test(TICKER_URL)) {
  console.error('TICKER_URL fehlt oder ist ungültig (z. B. https://btslive.example.de)');
  process.exit(2);
}

// „ws“ aus BTS (oder global) laden – BTS bringt es ohnehin mit
function loadWs() {
  const dirs = [process.env.BTS_DIR, __dirname, process.cwd()].filter(Boolean);
  for (const d of dirs) {
    try { return require(require.resolve('ws', { paths: [d, path.join(d, 'node_modules')] })); } catch (e) { /* weiter */ }
  }
  try { return require('ws'); } catch (e) {
    console.error('Paket „ws“ nicht gefunden. BTS_DIR auf das BTS-Verzeichnis setzen oder hier „npm install ws“ ausführen.');
    process.exit(2);
  }
}
const WebSocket = loadWs();

// ---------------------------------------------------------------- Warteschlange
// Ein neuer Gesamtstand (tset) ersetzt alles Vorherige; Spielstände je Spiel nur der neueste.
let pendingSet = null;
const pendingUpdates = new Map();
let password = null;   // kommt von BTS (…/update?password=…)
let client = null;     // aktuelle Verbindung von BTS

function enqueue(msg) {
  if (msg.type === 'tset') {
    pendingSet = msg;
    pendingUpdates.clear();
  } else if (msg.type === 'tupdate_match' && msg.match && msg.match._id != null) {
    pendingUpdates.delete(String(msg.match._id));   // Reihenfolge: neueste ans Ende
    pendingUpdates.set(String(msg.match._id), msg);
  }
  kick();
}

// ---------------------------------------------------------------- Senden
function noProxy(host) {
  if (/^(localhost|127\.|\[?::1\]?$)/.test(host)) return true;
  const list = (process.env.NO_PROXY || process.env.no_proxy || '').split(',').map((x) => x.trim()).filter(Boolean);
  return list.some((p) => p === '*' || host === p.replace(/^\./, '') || host.endsWith(p.startsWith('.') ? p : '.' + p));
}

function post(body) {
  const u = new URL(TICKER_URL + '/api/bts/push');
  const secure = u.protocol === 'https:';
  const port = u.port || (secure ? 443 : 80);
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '';
  const headers = {
    'Content-Type': 'application/json',
    'Content-Encoding': 'gzip',
    'Content-Length': body.length,
    'X-Ticker-Password': password || '',
    'User-Agent': 'bts-liveticker-' + VERSION,
  };
  return new Promise((resolve, reject) => {
    const done = (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = {};
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { /* leer */ }
        resolve({ status: res.statusCode, json });
      });
    };
    const send = (socket) => {
      const opts = { method: 'POST', host: u.hostname, port, path: u.pathname, headers, timeout: 30000 };
      if (socket) { opts.createConnection = () => socket; opts.agent = false; }
      const req = (secure ? https : http).request(opts, done);
      req.on('timeout', () => req.destroy(new Error('Zeitüberschreitung')));
      req.on('error', reject);
      req.end(body);
    };
    if (!proxy || noProxy(u.hostname)) return send(null);
    // Über den Proxy der Halle: Tunnel per CONNECT, darin TLS zum Ticker
    const p = new URL(proxy.includes('://') ? proxy : 'http://' + proxy);
    const ph = {};
    if (p.username) ph['Proxy-Authorization'] = 'Basic ' + Buffer.from(decodeURIComponent(p.username) + ':' + decodeURIComponent(p.password)).toString('base64');
    const creq = http.request({ host: p.hostname, port: p.port || 3128, method: 'CONNECT', path: u.hostname + ':' + port, headers: ph, timeout: 15000 });
    creq.on('connect', (res, sock) => {
      if (res.statusCode !== 200) { sock.destroy(); return reject(new Error('Proxy lehnt ab: ' + res.statusCode)); }
      send(secure ? tls.connect({ socket: sock, servername: u.hostname }) : sock);
    });
    creq.on('timeout', () => creq.destroy(new Error('Proxy antwortet nicht')));
    creq.on('error', reject);
    creq.end();
  });
}

let sending = false;
let lastSent = 0;
let failing = null;   // Text des letzten Fehlers (für BTS-Status), null = alles gut
let delay = 1000;
let timer = null;

function kick(ms) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(flush, ms || 0);
}

function tellBts(message) {
  if (!client || client.readyState !== WebSocket.OPEN) return;
  try { client.send(JSON.stringify({ type: 'error', message })); } catch (e) { /* egal */ }
}

// BTS trennen: BTS verbindet sich nach 1 s neu und schickt dabei den Gesamtstand
function reconnectBts(reason) {
  if (!client) return;
  log('BTS neu verbinden (' + reason + ')');
  try { client.close(1012, reason); } catch (e) { client.terminate(); }
}

async function flush() {
  timer = null;
  if (sending || !password) return;
  const msgs = [];
  if (pendingSet) msgs.push(pendingSet);
  for (const m of pendingUpdates.values()) msgs.push(m);
  const heartbeat = !msgs.length;
  if (heartbeat && Date.now() - lastSent < HEARTBEAT_MS - 500) return kick(HEARTBEAT_MS - (Date.now() - lastSent));
  // Was jetzt unterwegs ist, aus der Warteschlange nehmen (bei Fehler zurück, sofern nichts Neueres kam)
  const set = pendingSet;
  const ups = new Map(pendingUpdates);
  pendingSet = null;
  pendingUpdates.clear();
  sending = true;
  try {
    const body = zlib.gzipSync(JSON.stringify({ bridge: VERSION, msgs }));
    const r = await post(body);
    if (r.status === 401) throw Object.assign(new Error('Ticker-Passwort falsch'), { auth: true });
    if (r.status !== 200) throw new Error('Ticker antwortet ' + r.status + (r.json.error ? ': ' + r.json.error : ''));
    lastSent = Date.now();
    delay = 1000;
    if (failing) {
      log('Ticker wieder erreichbar');
      failing = null;
      reconnectBts('Verbindung wieder da');   // BTS-Status zurücksetzen und Gesamtstand neu
    } else if (r.json.resync) {
      reconnectBts('Ticker möchte den Gesamtstand');
    }
    if (msgs.length) log('gesendet:', msgs.map((m) => m.type).join(', '));
    if (r.json.errors) log('Ticker meldet:', r.json.errors.join('; '));
  } catch (e) {
    if (set && !pendingSet) pendingSet = set;
    if (!pendingSet) for (const [id, m] of ups) if (!pendingUpdates.has(id)) pendingUpdates.set(id, m);
    const text = e.auth ? 'Ticker-Passwort falsch' : 'Ticker nicht erreichbar: ' + e.message;
    if (failing !== text) {
      log(text);
      tellBts('Bridge: ' + text);
    }
    failing = text;
    delay = Math.min(delay * 2, e.auth ? 60000 : 15000);
  } finally {
    sending = false;
  }
  kick(failing ? delay : (pendingSet || pendingUpdates.size ? 0 : HEARTBEAT_MS));
}

// ---------------------------------------------------------------- Empfang von BTS
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('BTS-Liveticker-Bridge → ' + TICKER_URL + '\n' +
    'BTS: ' + (client ? 'verbunden' : 'nicht verbunden') + '\n' +
    'Ticker: ' + (failing || (lastSent ? 'ok, zuletzt ' + new Date(lastSent).toLocaleTimeString('de-DE') : 'noch nichts gesendet')) + '\n');
});
const wss = new WebSocket.Server({ noServer: true, maxPayload: 32 * 1024 * 1024 });

server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url, 'http://x');
  if (!/\/update\/?$/.test(u.pathname)) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, u.searchParams.get('password') || ''));
});

wss.on('connection', (ws, pw) => {
  if (client && client !== ws) { try { client.terminate(); } catch (e) { /* egal */ } }
  client = ws;
  password = pw;
  log('BTS verbunden');
  if (failing) tellBts('Bridge: ' + failing);
  ws.on('message', (buf) => {
    let msg;
    try { msg = JSON.parse(buf.toString('utf8')); } catch (e) { return; }
    if (!msg || !msg.type) return;
    if (msg.type === 'tset' || msg.type === 'tupdate_match') enqueue(msg);
    try { ws.send(JSON.stringify({ type: 'answer', status: 'ok', rid: msg.rid })); } catch (e) { /* egal */ }
  });
  ws.on('close', () => {
    if (client === ws) { client = null; log('BTS getrennt'); }
  });
  ws.on('error', () => {});
  kick(2000);   // BTS schickt gleich nach dem Verbinden den Gesamtstand – kurz darauf warten
});

server.listen(PORT, HOST, () => {
  log(`BTS-Liveticker-Bridge (${VERSION}) – BTS-Ticker-URL: ws://${HOST === '0.0.0.0' ? '<diese-IP>' : 'localhost'}:${PORT}/update → ${TICKER_URL}`);
});
server.on('error', (e) => { console.error('Bridge kann nicht starten:', e.message); process.exit(1); });
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
