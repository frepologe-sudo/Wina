// Ordnet Spiele verschiedener Anbieter einander zu. Im Zweifel wird nicht zusammengeführt.
const ALIAS = [[/munich/g, 'munchen'], [/cologne/g, 'koln'], [/monchengladbach|m'?gladbach/g, 'gladbach'],
  [/\bman\b(?=.*(united|utd|city))/g, 'manchester'], [/\butd\b/g, 'united'], [/\bspurs\b/g, 'tottenham'], [/\bleverkusen\b/g, 'leverkusen']];
const FILLER = new Set(['fc', 'sc', 'sv', 'vfb', 'vfl', 'tsg', 'fsv', 'afc', 'cf', 'rb', 'rcd', 'ac', 'as', 'ss', 'ssc', 'us', 'club', 'de', 'der', 'und', 'and', 'fk', 'bsc', 'hsv', 'spvgg']);

export const tokens = (s) => {
  let x = String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ß/g, 'ss');
  for (const [a, b] of ALIAS) x = x.replace(a, b);
  const all = x.split(/[^a-z0-9]+/).filter(Boolean), core = all.filter((t) => !FILLER.has(t) && !/^\d+$/.test(t));
  return core.length ? core : all;
};

// 2 = gleich, 1 = ein Name steckt vollständig im anderen, 0.5 = teilweise, 0 = verschieden
export const similar = (a, b) => {
  const A = tokens(a), B = tokens(b), n = A.filter((t) => B.includes(t)).length;
  if (n === A.length && n === B.length) return 2;
  if (n && (n === A.length || n === B.length)) return 1;
  return n ? 0.5 : 0;
};

const SECOND = /\b(ii|u ?\d\d|women|frauen|w|reserves|amateure)\b/i;

// candidates: [{id, home, away, ko}] derselben Liga. Ergebnis: {id} | {isNew} | {review: Grund}
export function matchEvent(e, candidates) {
  const near = candidates.filter((c) => c.ko && e.ko && Math.abs(c.ko - e.ko) <= 3 * 36e5);
  const sure = [], maybe = [];
  for (const c of near) {
    if (SECOND.test(c.home + ' ' + c.away) !== SECOND.test(e.home + ' ' + e.away)) continue;
    const h = similar(c.home, e.home), a = similar(c.away, e.away), exactKo = Math.abs(c.ko - e.ko) <= 6e5;
    if (h >= 1 && a >= 1) sure.push(c);
    else if (exactKo && (h === 2 && a > 0 || a === 2 && h > 0)) sure.push(c);
    else if (h >= 1 || a >= 1) maybe.push([c, 'ähnliches Spiel vorhanden, Name nicht eindeutig']);
    else if (similar(c.home, e.away) >= 1 && similar(c.away, e.home) >= 1) maybe.push([c, 'Heim und Gast vertauscht']);
  }
  if (sure.length === 1) return { id: sure[0].id };
  if (sure.length > 1) return { review: 'mehrere passende Spiele' };
  if (maybe.length) return { review: maybe[0][1] };
  return { isNew: true };
}
