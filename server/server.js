// Folia Envíos: relevo temporal para mandar documentos del PC al celular.
// Sin dependencias. Los archivos se guardan en disco temporal y se borran al descargarse o a las 24 h.
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), os = require('os');

const PORT = process.env.PORT || 8787;
const DIR = path.join(os.tmpdir(), 'folia-envios');
const MAX_FILE = 80 * 1024 * 1024, MAX_CH = 400 * 1024 * 1024, MAX_TOTAL = 1500 * 1024 * 1024, TTL = 24 * 3600e3;
const ORIGINS = (process.env.ORIGINS || 'https://folia-lector.onrender.com,http://localhost:8766,http://localhost:8765').split(',');
fs.mkdirSync(DIR, { recursive: true });

const codes = new Map();     // código de 6 dígitos -> { ch, exp }
const files = new Map();     // canal -> [{ id, name, size, type, at }]
const tries = new Map();     // ip -> { n, t }
const delivered = new Map(); // id -> hora de entrega (para avisar al PC)
const isCh = c => /^[a-f0-9]{32}$/.test(c);

function send(res, code, body, headers = {}) {
  const json = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(code, { 'Content-Type': json ? 'application/json' : 'text/plain; charset=utf-8', ...headers });
  res.end(json ? JSON.stringify(body) : body);
}
function readJson(req) {
  return new Promise(r => { let b = ''; req.on('data', c => { b += c; if (b.length > 4096) req.destroy(); }); req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r({}); } }); });
}
function limited(ip) {
  const now = Date.now(), t = tries.get(ip) || { n: 0, t: now };
  if (now - t.t > 60e3) { t.n = 0; t.t = now; }
  t.n++; tries.set(ip, t); return t.n > 12;
}
const used = list => (list || []).reduce((a, f) => a + f.size, 0);
const total = () => [...files.values()].reduce((a, l) => a + used(l), 0);
function removeFile(ch, id) {
  const l = files.get(ch) || [];
  files.set(ch, l.filter(f => f.id !== id));
  fs.rm(path.join(DIR, ch + '-' + id), () => { });
}
setInterval(() => {
  const now = Date.now();
  for (const [c, v] of codes) if (v.exp < now) codes.delete(c);
  for (const [id, t] of delivered) if (now - t > TTL) delivered.delete(id);
  for (const [ch, l] of files) for (const f of l) if (now - f.at > TTL) removeFile(ch, f.id);
}, 60e3).unref();

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  const cors = { 'Access-Control-Allow-Origin': ORIGINS.includes(origin) ? origin : ORIGINS[0], 'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,X-Name', 'Access-Control-Max-Age': '86400' };
  for (const [k, v] of Object.entries(cors)) res.setHeader(k, v);
  if (req.method === 'OPTIONS') return send(res, 204, '');
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const url = new URL(req.url, 'http://x'), p = url.pathname.split('/').filter(Boolean);
  if (p[0] !== 'health') console.log(new Date().toISOString(), req.method, url.pathname.replace(/[a-f0-9]{32}/, ch => ch.slice(0, 6) + '…'));

  try {
    if (!p.length || p[0] === 'health') return send(res, 200, { ok: true });

    // El celular pide un código para vincularse (crea o reutiliza su canal)
    if (req.method === 'POST' && p[0] === 'pair' && p[1] === 'start') {
      if (limited(ip)) return send(res, 429, { error: 'Demasiados intentos' });
      const body = await readJson(req);
      const ch = isCh(body.ch) ? body.ch : crypto.randomBytes(16).toString('hex');
      let code; do code = String(crypto.randomInt(0, 1e6)).padStart(6, '0'); while (codes.has(code));
      codes.set(code, { ch, exp: Date.now() + 10 * 60e3, name: String(body.name || 'Celular').slice(0, 40) });
      return send(res, 200, { ch, code, exp: 600 });
    }
    // El PC canjea el código y obtiene el canal del celular
    if (req.method === 'POST' && p[0] === 'pair' && p[1] === 'claim') {
      if (limited(ip)) return send(res, 429, { error: 'Demasiados intentos, espera un minuto' });
      const { code } = await readJson(req), v = codes.get(String(code || '').trim());
      if (!v || v.exp < Date.now()) return send(res, 404, { error: 'Código incorrecto o vencido' });
      codes.delete(String(code).trim());
      return send(res, 200, { ch: v.ch, name: v.name });
    }

    if (p[0] === 'c' && isCh(p[1]) && p[2] === 'files') {
      const ch = p[1], list = files.get(ch) || [];
      if (req.method === 'GET' && !p[3]) return send(res, 200, list.map(({ id, name, size, at }) => ({ id, name, size, at })));
      if (req.method === 'PUT' && !p[3]) {
        const size = +req.headers['content-length'] || 0;
        if (!size) return send(res, 411, { error: 'Falta el tamaño' });
        if (size > MAX_FILE) return send(res, 413, { error: 'Archivo muy grande (máx. 80 MB)' });
        if (used(list) + size > MAX_CH || total() + size > MAX_TOTAL) return send(res, 507, { error: 'Bandeja llena; abre Folia en el celular para recibir lo pendiente' });
        const id = crypto.randomBytes(8).toString('hex'), dest = path.join(DIR, ch + '-' + id);
        const name = decodeURIComponent(req.headers['x-name'] || 'documento').replace(/[\\/\0]/g, '_').slice(0, 200);
        let got = 0; const out = fs.createWriteStream(dest);
        req.on('data', c => { got += c.length; if (got > MAX_FILE) { req.destroy(); out.destroy(); fs.rm(dest, () => { }); } });
        req.pipe(out);
        out.on('finish', () => {
          if (got !== size) { fs.rm(dest, () => { }); return send(res, 400, { error: 'Envío incompleto' }); }
          list.push({ id, name, size, type: req.headers['content-type'] || 'application/octet-stream', at: Date.now() });
          files.set(ch, list); send(res, 201, { id });
        });
        out.on('error', () => send(res, 500, { error: 'No se pudo guardar' }));
        return;
      }
      if (req.method === 'GET' && p[4] === 'status') return send(res, 200, { state: list.some(x => x.id === p[3]) ? 'pending' : delivered.has(p[3]) ? 'delivered' : 'unknown' });
      const f = list.find(x => x.id === p[3]);
      if (!f) return send(res, 404, { error: 'No existe' });
      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': f.type, 'Content-Length': f.size, 'X-Name': encodeURIComponent(f.name), 'Access-Control-Expose-Headers': 'X-Name' });
        return fs.createReadStream(path.join(DIR, ch + '-' + f.id)).pipe(res);
      }
      if (req.method === 'DELETE') { removeFile(ch, f.id); delivered.set(f.id, Date.now()); return send(res, 200, { ok: true }); }
    }
    send(res, 404, { error: 'No encontrado' });
  } catch (e) { console.error(e); send(res, 500, { error: 'Error del servidor' }); }
});
server.requestTimeout = 15 * 60e3;
server.listen(PORT, () => console.log('Folia Envíos en el puerto', PORT));
