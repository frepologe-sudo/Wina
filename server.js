import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { timingSafeEqual, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { openDb } from './db.js';
import { save, state } from './store.js';
import { Collector } from './collector.js';
import providers from './providers/index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LABELS = { ...Object.fromEntries(providers.map((p) => [p.name, p.label])), manual: 'Manuell' };
const LOCAL = ['127.0.0.1', 'localhost', '::1'];
const hash = (s) => createHash('sha256').update(String(s)).digest(), same = (a, b) => timingSafeEqual(hash(a), hash(b));

export function createApp({ db, collector, token = '' }) {
  const page = readFileSync(join(ROOT, 'public', 'index.html'), 'utf8').replace('<head>', '<head><script>window.QF_SERVER=1</script>');
  const send = (res, code, body, h = {}) => { const s = typeof body === 'string'; res.writeHead(code, { 'content-type': s ? 'text/html; charset=utf-8' : 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', ...h }); res.end(s ? body : JSON.stringify(body)); };
  const read = async (req) => { let n = 0; const a = []; for await (const c of req) { if ((n += c.length) > 5e6) throw Object.assign(Error('Zu groß'), { code: 413 }); a.push(c); } try { return JSON.parse(Buffer.concat(a).toString() || '{}'); } catch { throw Object.assign(Error('Kein gültiges JSON'), { code: 400 }); } };

  return http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://x'), host = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
      if (token) {
        const c = /(?:^|;\s*)qf=([^;]+)/.exec(req.headers.cookie || '')?.[1], q = u.searchParams.get('token');
        if (q && same(q, token)) return send(res, 302, '', { location: '/', 'set-cookie': `qf=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` });
        if (!c || !same(decodeURIComponent(c), token)) return send(res, 401, '<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><form style="font:18px sans-serif;padding:24px"><label>Passwort<br><input name="token" type="password" style="font-size:18px;padding:10px"></label> <button style="font-size:18px;padding:10px">Öffnen</button></form>');
      } else if (!LOCAL.includes(host)) return send(res, 403, { error: 'Nur lokal erreichbar' });
      if (req.method === 'GET' && u.pathname === '/') return send(res, 200, page);
      if (req.method === 'GET' && u.pathname === '/api/state')
        return send(res, 200, { now: Date.now(), matches: state(db, LABELS), providers: collector.status(), review: db.prepare('SELECT provider, home, away, ko, reason FROM review WHERE ko>? ORDER BY ko LIMIT 30').all(Date.now()) });
      if (req.method === 'GET' && u.pathname === '/api/history')
        return send(res, 200, db.prepare('SELECT book, market, provider, odds, ts FROM history WHERE event_id=? AND market=? ORDER BY ts').all(u.searchParams.get('event') || '', u.searchParams.get('market') || '').map((x) => ({ ...x, odds: JSON.parse(x.odds) })));
      if (req.method === 'POST') {
        if (req.headers['x-app'] !== '1') return send(res, 403, { error: 'Nicht erlaubt' });
        const b = await read(req);
        if (u.pathname === '/api/refresh') {
          const s = await collector.run(true);
          return send(res, 200, { ...s, msg: s.errors.length ? s.errors.join('\n') : s.calls ? `${s.quotes} Quoten geladen, ${s.changed} neu oder geändert.` : 'Kein Abruf: gerade erst aktualisiert oder Kontingent geschont.' });
        }
        if (u.pathname === '/api/hide') { db.prepare('UPDATE events SET hidden=1 WHERE id=?').run(String(b.id)); return send(res, 200, { ok: true }); }
        if (u.pathname === '/api/import') return send(res, 200, importManual(db, b.matches));
      }
      send(res, 404, { error: 'Nicht gefunden' });
    } catch (e) { if (!e.code) console.error(e); send(res, Number(e.code) || 500, { error: Number(e.code) ? e.message : 'Interner Fehler' }); }
  });
}

// Handeingaben aus der App landen in derselben Datenbank
export function importManual(db, list, now = Date.now()) {
  if (!Array.isArray(list) || list.length > 500) throw Object.assign(Error('Ungültige Daten'), { code: 400 });
  const str = (s) => String(s || '').slice(0, 80), ev = [];
  for (const m of list) {
    const home = str(m.home), away = str(m.away), quotes = [], add = (book, market, x) => quotes.push({ book, market, odds: x.o, ts: Number(x.ts) || now, label: str(x.src) || 'manual' });
    for (const [k, x] of Object.entries(m.wm || {})) add('Winamax', k, x);
    for (const [k, a] of Object.entries(m.ref || {})) for (const x of [].concat(a)) if (!/winamax/i.test(x.b)) add(str(x.b) || 'Referenz', k, x);
    const extra = {}, pos = (a, n) => Array.isArray(a) && a.length === n && a.every((x) => x > 0 && x < 20);
    if (pos(m.xg, 2)) extra.xg = m.xg.map(Number);
    if (m.st && ['hf', 'ha', 'af', 'aa', 'n'].every((f) => Number(m.st[f]) >= 0)) extra.st = Object.fromEntries(['hf', 'ha', 'af', 'aa', 'n'].map((f) => [f, Number(m.st[f])]));
    if (m.pl?.length) extra.pl = m.pl.slice(0, 60).map((p) => ({ n: str(p.n), side: p.side === 'G' ? 'G' : 'H', o: Number(p.o), x: Number(p.x) || 0, ts: Number(p.ts) || now, src: str(p.src) })).filter((p) => p.o > 1);
    // Ohne Anpfiff: nur bei genau einem passenden kommenden Spiel zuordnen
    let ko = Number(m.ko) || 0;
    if (!ko) { const c = db.prepare('SELECT ko FROM events WHERE ko>? AND lower(home)=lower(?) AND lower(away)=lower(?)').all(now, home, away); if (c.length !== 1) throw Object.assign(Error(`${home} – ${away}: Bitte den Anpfiff angeben, damit das Spiel eindeutig zugeordnet wird.`), { code: 400 }); ko = c[0].ko; }
    ev.push({ extId: `${home}|${away}|${new Date(ko).toISOString().slice(0, 10)}`.toLowerCase(), home, away, league: '', ko, extra: Object.keys(extra).length ? extra : null, quotes });
  }
  return save(db, 'manual', ev, now);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (existsSync(join(ROOT, '.env'))) process.loadEnvFile(join(ROOT, '.env'));
  const env = process.env, hostName = env.HOST || '127.0.0.1', port = Number(env.PORT) || 8080, token = env.ACCESS_TOKEN || '';
  if (!LOCAL.includes(hostName) && token.length < 12) { console.error('Für Zugriff aus dem Netzwerk muss ACCESS_TOKEN mindestens 12 Zeichen haben.'); process.exit(1); }
  const cfg = JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8')), db = openDb(join(ROOT, 'data', 'quoten.db'));
  const collector = new Collector({ db, cfg, env, providers });
  if (!providers.some((p) => collector.active(p))) console.log('Noch kein API-Schlüssel in .env. Manuelle Importe funktionieren trotzdem.');
  createApp({ db, collector, token }).listen(port, hostName, () => console.log(`Quoten-Finder läuft auf http://${LOCAL.includes(hostName) ? 'localhost' : '<IP dieses Geräts>'}:${port}`));
  collector.start();
}
