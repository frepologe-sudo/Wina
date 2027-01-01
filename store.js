import { randomUUID } from 'node:crypto';
import { tx } from './db.js';
import { matchEvent, similar } from './match.js';

const KEY = /^(1X2|H1X2|DC|BTTS|(OU|HOU|AH):-?\d+(\.\d+)?)$/;
const SIZE = (k) => (/^(1X2|H1X2|DC)$/.test(k) ? 3 : 2);

// Ein Buchmacher, ein Name, egal welcher Anbieter ihn liefert
export const bookName = (key, title) => {
  const k = String(key || title).toLowerCase();
  if (/^winamax([._ ]?de)?$/.test(k)) return 'Winamax';
  if (/winamax/.test(k)) return null; // FR und ES haben eigene Quoten
  const names = { pinnacle: 'Pinnacle', betfair_ex_eu: 'Betfair Exchange', 'betfair-ex': 'Betfair Exchange', bet365: 'bet365' };
  return names[k] || String(title || key).replace(/\s*\((DE|EU)\)$/i, '').trim().slice(0, 60);
};

export const validOdds = (market, odds) => {
  if (!KEY.test(market) || !Array.isArray(odds) || odds.length !== SIZE(market)) return false;
  if (!odds.every((o) => Number.isFinite(o) && o > 1 && o < 1001)) return false;
  const sum = odds.reduce((s, o) => s + 1 / o, 0) / (market === 'DC' ? 2 : 1);
  return sum > 0.9 && sum < 1.35;
};

/* Einheitliches Format aller Anbieter:
   {extId, home, away, league, ko, extra?, quotes: [{book, title?, market, odds, ts}]} */
export function save(db, provider, events, now = Date.now()) {
  const st = { events: 0, quotes: 0, changed: 0, rejected: 0, review: 0 };
  const q = {
    alias: db.prepare('SELECT event_id FROM aliases WHERE provider=? AND ext_id=?'),
    cand: db.prepare('SELECT id, home, away, ko FROM events WHERE (league=? OR league=\'\' OR ?=\'\') AND ko BETWEEN ? AND ?'),
    addEv: db.prepare('INSERT INTO events(id,home,away,league,ko,created) VALUES(?,?,?,?,?,?)'),
    addAl: db.prepare('INSERT OR REPLACE INTO aliases VALUES(?,?,?)'),
    ev: db.prepare('SELECT home, away FROM events WHERE id=?'),
    dup: db.prepare('SELECT 1 FROM aliases WHERE provider=? AND event_id=?'),
    ko: db.prepare('UPDATE events SET ko=? WHERE id=?'),
    extra: db.prepare('UPDATE events SET extra=? WHERE id=?'),
    getEx: db.prepare('SELECT extra FROM events WHERE id=?'),
    rev: db.prepare('INSERT OR REPLACE INTO review VALUES(?,?,?,?,?,?,?)'),
    unrev: db.prepare('DELETE FROM review WHERE provider=? AND ext_id=?'),
    get: db.prepare('SELECT odds, src_ts FROM quotes WHERE event_id=? AND book=? AND market=?'),
    put: db.prepare('INSERT OR REPLACE INTO quotes VALUES(?,?,?,?,?,?,?)'),
    hist: db.prepare('INSERT INTO history(event_id,book,market,provider,odds,ts) VALUES(?,?,?,?,?,?)'),
  };
  tx(db, () => {
    for (const e of events) {
      if (!e.home || !e.away || !e.ko || !e.extId) { st.rejected++; continue; }
      let id = q.alias.get(provider, e.extId)?.event_id;
      if (!id) {
        const lg = e.league || '', r = matchEvent(e, q.cand.all(lg, lg, e.ko - 108e5, e.ko + 108e5));
        if (r.review) { q.rev.run(provider, e.extId, e.home, e.away, e.ko, r.review, now); st.review++; continue; }
        id = r.id;
        // Zwei Spiele desselben Anbieters dürfen nicht unbemerkt zu einem werden
        if (id && provider !== 'manual') {
          const c = q.ev.get(id), dup = q.dup.get(provider, id);
          if (dup && (similar(c.home, e.home) < 2 || similar(c.away, e.away) < 2)) { q.rev.run(provider, e.extId, e.home, e.away, e.ko, 'Anbieter führt zwei ähnliche Spiele', now); st.review++; continue; }
        }
        if (r.isNew) { id = randomUUID().slice(0, 13); q.addEv.run(id, e.home, e.away, lg, e.ko, now); }
        q.addAl.run(provider, e.extId, id); q.unrev.run(provider, e.extId);
      } else if (provider !== 'manual') q.ko.run(e.ko, id);
      st.events++;
      if (e.extra) q.extra.run(JSON.stringify({ ...JSON.parse(q.getEx.get(id).extra || '{}'), ...e.extra }), id);
      for (const x of e.quotes || []) {
        const book = bookName(x.book, x.title), ts = Math.min(x.ts || 0, now);
        if (!book) continue;
        // Ohne Zeitstempel ist eine Quote nicht nachvollziehbar
        if (!ts || !validOdds(x.market, x.odds)) { st.rejected++; continue; }
        const old = q.get.get(id, book, x.market), odds = JSON.stringify(x.odds);
        if (old && old.src_ts > ts) continue;
        q.put.run(id, book, x.market, x.label || provider, odds, ts, now); st.quotes++;
        if (!old || old.odds !== odds) { q.hist.run(id, book, x.market, x.label || provider, odds, ts); st.changed++; }
      }
    }
  });
  return st;
}

export function state(db, labels, now = Date.now()) {
  const ev = db.prepare('SELECT * FROM events WHERE hidden=0 AND ko>? ORDER BY ko').all(now - 3 * 36e5);
  const qs = db.prepare('SELECT * FROM quotes WHERE event_id=?');
  const hs = db.prepare("SELECT book, market, odds, ts FROM history WHERE event_id=? AND book IN ('Winamax','Pinnacle') ORDER BY ts");
  return ev.map((e) => {
    const x = JSON.parse(e.extra || '{}'), m = { id: e.id, home: e.home, away: e.away, league: e.league, ko: e.ko, wm: {}, ref: {}, pl: x.pl || [], h: {} };
    if (x.xg) m.xg = x.xg;
    if (x.st) m.st = x.st;
    for (const q of qs.all(e.id)) {
      const o = JSON.parse(q.odds), src = labels[q.provider] || q.provider;
      if (q.book === 'Winamax') m.wm[q.market] = { o, ts: q.src_ts, src };
      else if (q.market !== 'DC') (m.ref[q.market] ||= []).push({ b: q.book, o, ts: q.src_ts, src });
    }
    for (const h of hs.all(e.id)) (m.h[h.market + '|' + h.book] ||= []).push([h.ts, JSON.parse(h.odds)]);
    return m;
  });
}

export const cleanup = (db, days, now = Date.now()) => tx(db, () => {
  const old = now - days * 864e5;
  for (const t of ['quotes', 'history', 'aliases']) db.prepare(`DELETE FROM ${t} WHERE event_id IN (SELECT id FROM events WHERE ko<?)`).run(old);
  db.prepare('DELETE FROM events WHERE ko<?').run(old);
  db.prepare('DELETE FROM review WHERE ko<?').run(now);
  db.prepare('DELETE FROM runs WHERE ts<?').run(now - 90 * 864e5);
});
