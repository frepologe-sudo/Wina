import { save, cleanup } from './store.js';
import { tx } from './db.js';

const startOfMonth = (t) => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); };
const endOfMonth = (t) => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); };

export class Collector {
  constructor({ db, cfg, env, providers, log = console.log }) { Object.assign(this, { db, cfg, env, providers, log, busy: null, sched: new Map() }); }

  active(p) { return !!(this.cfg.providers[p.name]?.enabled && this.env[p.env]); }

  // Wie viel heute noch ausgegeben werden darf. Der Rest des Monats bleibt gedeckt.
  budget(p, now) {
    const c = this.cfg.providers[p.name], used = this.db.prepare('SELECT COALESCE(SUM(cost),0) n FROM runs WHERE provider=? AND ts>=?').get(p.name, startOfMonth(now)).n;
    const last = this.db.prepare('SELECT remaining FROM runs WHERE provider=? AND remaining IS NOT NULL AND ts>=? ORDER BY id DESC').get(p.name, startOfMonth(now));
    const left = Math.max(0, Math.min(c.monthlyLimit - used, last?.remaining ?? Infinity));
    const day0 = new Date(now).setUTCHours(0, 0, 0, 0), today = this.db.prepare('SELECT COALESCE(SUM(cost),0) n FROM runs WHERE provider=? AND ts>=?').get(p.name, day0).n;
    const days = Math.max(1, Math.ceil((endOfMonth(now) - day0) / 864e5)), usable = Math.max(0, left - c.monthlyLimit * c.reservePercent / 100);
    return { left, today: Math.max(0, Math.floor((usable + today) / days) - today), usable: Math.floor(usable) };
  }

  interval(kos, now) {
    const next = Math.min(...kos.filter((k) => k > now)) - now, r = this.cfg.refreshHours;
    return (next < 6 * 36e5 ? r.under6h : next < 48 * 36e5 ? r.under48h : r.later) * 36e5;
  }

  async kickoffs(p, ctx, now) {
    const id = p.name + ctx.league, c = this.sched.get(id);
    if (c && now - c.ts < 6 * 36e5) return c.kos;
    const kos = p.schedule ? await p.schedule(ctx) : this.db.prepare('SELECT ko FROM events WHERE league=? AND ko>?').all(ctx.leagueName, now).map((x) => x.ko);
    this.sched.set(id, { ts: now, kos });
    return kos;
  }

  run(force = false, now = Date.now()) { return (this.busy ||= this._run(force, now).finally(() => { this.busy = null; })); }

  async _run(force, now) {
    const sum = { calls: 0, quotes: 0, changed: 0, review: 0, skipped: 0, errors: [] };
    const note = (p, l, ok, cost, remaining, msg) => this.db.prepare('INSERT INTO runs(provider,league,ts,ok,cost,remaining,msg) VALUES(?,?,?,?,?,?,?)').run(p.name, l, now, ok ? 1 : 0, cost, remaining, msg);
    for (const p of this.providers) {
      if (!this.active(p)) continue;
      const cfg = this.cfg.providers[p.name];
      // Am längsten wartende Liga zuerst
      const lastOf = (l) => this.db.prepare('SELECT ts FROM runs WHERE provider=? AND league=? ORDER BY id DESC').get(p.name, l.name)?.ts || 0;
      for (const l of this.cfg.leagues.filter((x) => x[p.name]).sort((a, b) => lastOf(a) - lastOf(b))) {
        const ctx = { key: this.env[p.env], base: cfg.baseUrl || p.baseUrl, league: l[p.name], leagueName: l.name, cfg, db: this.db, now, from: now, to: now + this.cfg.lookaheadDays * 864e5 };
        try {
          const last = lastOf(l), b = this.budget(p, now), allowed = force ? b.usable : b.today;
          if (force ? now - last < 6e4 : last && now - last < this.cfg.refreshHours.under6h * 36e5) { sum.skipped++; continue; }
          if (!force) {
            const kos = (await this.kickoffs(p, ctx, now)).filter((k) => k > now && k < ctx.to);
            if (!kos.length && (p.schedule || last && now - last < this.cfg.refreshHours.later * 36e5)) continue;
            if (kos.length && last && now - last < this.interval(kos, now)) continue;
          }
          if (p.cost(cfg) > allowed) { sum.skipped++; continue; }
          const r = await p.fetch({ ...ctx, budget: allowed }), s = save(this.db, p.name, r.events, now);
          sum.calls++; sum.quotes += s.quotes; sum.changed += s.changed; sum.review += s.review;
          note(p, l.name, true, r.cost, r.remaining, `${l.name}: ${s.events} Spiele, ${s.quotes} Quoten`);
          this.sched.delete(p.name + ctx.league);
        } catch (e) {
          const msg = String(e.message).slice(0, 200);
          note(p, l.name, false, e.cost || 0, e.quota ? 0 : null, `${l.name}: ${msg}`);
          sum.errors.push(`${p.label}, ${l.name}: ${msg}`); this.log(`[${p.name}] ${l.name}: ${msg}`);
          if (e.quota || e.status === 401) break;
        }
      }
    }
    cleanup(this.db, this.cfg.historyDays, now);
    return sum;
  }

  status(now = Date.now()) {
    return this.providers.map((p) => {
      const last = this.db.prepare('SELECT ts, ok, msg FROM runs WHERE provider=? ORDER BY id DESC').get(p.name);
      return { name: p.name, label: p.label, active: this.active(p), last: last || null, remaining: this.active(p) ? this.budget(p, now).left : null };
    });
  }

  start(everyMs = 9e5) {
    const tick = () => this.run().then((s) => s.calls && this.log(`${new Date().toISOString()} ${s.quotes} Quoten, ${s.changed} geändert`)).catch((e) => this.log('Abruf fehlgeschlagen: ' + e.message));
    tick(); return setInterval(tick, everyMs);
  }
}
