import { inflateRawSync } from 'node:zlib';

/* News tone, from GDELT's daily event files.
 *
 * WHY THE DAILY FILES AND NOT THE SEARCH API. The DOC 2.0 API gives a tone
 * series in one request, and it was tried first. It answers "429, one request
 * every five seconds" to a single request a minute when the caller shares an
 * address with anyone else, which a VPS and a container both do. A nightly job
 * cannot rest on that. The daily event export is a static file published for
 * download, one per day, back to 2013.
 *
 * WHAT IS KEPT. Per day and topic: how many articles, how many events, the
 * average tone and the average Goldstein score. The file also carries actor
 * names and article addresses. They are read to count distinct articles and
 * then go out of scope, which is the same rule issue_signal lives by: counts
 * and scores, never who said what.
 *
 * WHAT TONE IS. GDELT's own dictionary score of the article an event came
 * from: positive words minus negative words, as a share of all words. It is
 * the press's vocabulary, not the public's mood, and South African coverage
 * sits well below zero on an ordinary day. Only its movement means anything.
 */

export const TOPICS = {
  all:        'All South African news',
  government: 'Government',
  business:   'Business and labour',
  unrest:     'Protest and strikes',
  conflict:   'Crime and conflict',
  world:      'World news',
} as const;
export type Topic = keyof typeof TOPICS;

export interface ToneRow {
  topic: Topic;
  day: string;          // the file's date, YYYY-MM-DD
  articles: number;
  events: number;
  tone: number;
  goldstein: number;
}

const URL_BASE = 'https://data.gdeltproject.org/events';

/* Column positions in the GDELT 1.0 event export, 58 columns since April 2013. */
const COL = { type1: 12, type2: 22, root: 28, goldstein: 30, tone: 34, geoCountry: 51, url: 57 };
const GOV = new Set(['GOV', 'LEG', 'JUD', 'ELI']);
const BIZ = new Set(['BUS', 'MNC', 'LAB']);

/** The single file inside a zip. GDELT's archives hold exactly one member, so
 *  a general zip reader would be a dependency bought for nothing. Sizes come
 *  from the central directory: the local header may leave them at zero. */
export function unzipSingle(zip: Buffer): Buffer {
  let eocd = zip.length - 22;
  while (eocd >= 0 && zip.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1;
  if (eocd < 0) throw new Error('not a zip file');
  const central = zip.readUInt32LE(eocd + 16);
  if (zip.readUInt32LE(central) !== 0x02014b50) throw new Error('zip directory damaged');
  const method = zip.readUInt16LE(central + 10);
  const size = zip.readUInt32LE(central + 20);
  const local = zip.readUInt32LE(central + 42);
  const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
  const body = zip.subarray(start, start + size);
  if (method === 0) return body;
  if (method !== 8) throw new Error(`zip method ${method} not supported`);
  return inflateRawSync(body, { maxOutputLength: 512 * 1024 * 1024 });
}

interface Acc { events: number; gold: number; articles: Map<string, number> }
const acc = (): Acc => ({ events: 0, gold: 0, articles: new Map() });

/** Fold one day's export into a row per topic. An article produces several
 *  events, all carrying its tone, so tone is averaged over distinct articles:
 *  otherwise one long report with twenty coded events counts twenty times. */
export function summarise(tsv: Buffer, day: string): ToneRow[] {
  const by: Record<Exclude<Topic, 'world'>, Acc> = {
    all: acc(), government: acc(), business: acc(), unrest: acc(), conflict: acc(),
  };
  let worldEvents = 0; let worldTone = 0; let worldGold = 0;

  let at = 0;
  while (at < tsv.length) {
    let end = tsv.indexOf(10, at);
    if (end === -1) end = tsv.length;
    const f = tsv.toString('latin1', at, end).split('\t');
    at = end + 1;
    if (f.length < 58) continue;
    const tone = Number(f[COL.tone]); const gold = Number(f[COL.goldstein]);
    if (!Number.isFinite(tone) || !Number.isFinite(gold)) continue;
    worldEvents += 1; worldTone += tone; worldGold += gold;
    if (f[COL.geoCountry] !== 'SF') continue;   // FIPS 10-4 for South Africa

    const url = f[COL.url]!.trim();
    const root = f[COL.root]!;
    const topics: Array<keyof typeof by> = ['all'];
    if (GOV.has(f[COL.type1]!) || GOV.has(f[COL.type2]!)) topics.push('government');
    if (BIZ.has(f[COL.type1]!) || BIZ.has(f[COL.type2]!)) topics.push('business');
    if (root === '14') topics.push('unrest');
    if (root === '18' || root === '19' || root === '20') topics.push('conflict');
    for (const t of topics) {
      by[t].events += 1; by[t].gold += gold; by[t].articles.set(url, tone);
    }
  }

  const rows: ToneRow[] = [];
  const r = (x: number) => Number(x.toFixed(4));
  for (const [topic, a] of Object.entries(by) as Array<[Topic, Acc]>) {
    if (a.events === 0) continue;
    let sum = 0; for (const t of a.articles.values()) sum += t;
    rows.push({ topic, day, articles: a.articles.size, events: a.events,
      tone: r(sum / a.articles.size), goldstein: r(a.gold / a.events) });
  }
  if (worldEvents > 0) {
    rows.push({ topic: 'world', day, articles: 0, events: worldEvents,
      tone: r(worldTone / worldEvents), goldstein: r(worldGold / worldEvents) });
  }
  return rows;
}

/** One day's rows, or null when GDELT published no file for it. That does
 *  happen (part of June 2025, for one), and a gap is stored as a gap. */
export async function fetchToneDay(day: string): Promise<ToneRow[] | null> {
  const url = `${URL_BASE}/${day.replaceAll('-', '')}.export.CSV.zip`;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(90_000) });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return summarise(unzipSingle(Buffer.from(await res.arrayBuffer())), day);
    } catch (error) {
      if (attempt >= 3) throw new Error(`GDELT ${day}: ${(error as Error).message}`);
      await new Promise((ok) => { setTimeout(ok, 2000 * 2 ** attempt); });
    }
  }
}
