/* Market signal. Draws what /api/market returns and computes no figure of its
   own. Chart idiom (paths, ticks, right-hand axis) carried over from Wallee. */

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const M = { data: null, symbol: 'JSE', horizon: 5, range: '1y', topic: null, api: null, showTip: null, hideTip: null };
const H = { 1: 'next day', 5: 'next week', 20: 'next month' };
const HN = { 1: '1 day', 5: '1 week', 20: '1 month' };

const price = (v, s = M.symbol) => (s === 'ZAR' ? `R${v.toFixed(2)}` : s === 'BTC' ? `$${Math.round(v).toLocaleString('en-US')}`
  : Math.round(v).toLocaleString('en-ZA').replace(/\s/g, '\u202f'));
const pct = (v, dp = 1) => `${v > 0 ? '+' : v < 0 ? '\u2212' : ''}${Math.abs(v * 100).toFixed(dp)}%`;
const day = (d, y) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', ...(y ? { year: 'numeric' } : {}) });
const chanceOf = (p) => (p < 0.01 ? 'under 1%' : `${Math.round(p * 100)}%`);

export function initMarket(deps) {
  Object.assign(M, deps);
  $('mk-symbol').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; M.symbol = b.dataset.s; M.topic = null; loadMarket(); });
  $('mk-body').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-h], button[data-r], button[data-t]'); if (!b) return;
    if (b.dataset.h) M.horizon = Number(b.dataset.h);
    if (b.dataset.r) M.range = b.dataset.r;
    if (b.dataset.t) M.topic = b.dataset.t;
    render();
    // The click replaced the button that had focus; hand it to the new one.
    const [k, v] = Object.entries(b.dataset)[0]; $('mk-body').querySelector(`button[data-${k}="${v}"]`)?.focus({ preventScroll: true });
  });
  let t; addEventListener('resize', () => { clearTimeout(t); t = setTimeout(redrawMarket, 150); });
}
export function redrawMarket() { if (M.data && !$('view-market').hidden) render(); }

export async function loadMarket() {
  const want = M.symbol;
  try { const d = await M.api(`/api/market?symbol=${want}`); if (want !== M.symbol) return; M.data = d; render(); }
  catch (e) { console.error(e); $('mk-body').innerHTML = `<section class="card"><div class="none">Couldn't load the market data: ${esc(e.message)}</div></section>`; }
}

/* ---- words ---- */
function moodWords(z) {
  if (z == null) return ['No reading', 'No recent news file'];
  const a = Math.abs(z); const side = z < 0 ? 'gloomier' : 'brighter';
  if (a < 0.35) return ['Normal', 'In line with the last 90 days'];
  return [`${a > 1.2 ? 'Much ' : 'A bit '}${side}`, 'Compared with the last 90 days'];
}
const DRV = { SPX: 'S&P 500', EEM: 'Emerging markets', ZAR: 'US dollar in rand', GOLD: 'Gold', BRENT: 'Brent oil', VIX: 'US volatility index', JSE: 'JSE All Share' };
const TOPIC = { all: 'South African news', government: 'Government news', business: 'Business and labour news', unrest: 'Protest and strike news', conflict: 'Crime and conflict news', world: 'World news' };
function driverWords({ feature: f, value: v }) {
  let m;
  if ((m = /^news_(\w+)_(shock|change|volume)$/.exec(f))) {
    const t = TOPIC[m[1]] ?? m[1];
    return m[2] === 'volume' ? [`${t}: amount`, `${v < 0 ? 'less' : 'more'} coverage than usual`]
      : m[2] === 'change' ? [`${t}: change`, `${v < 0 ? 'darker' : 'brighter'} than a week earlier`] : [`${t}: tone`, `${v < 0 ? 'darker' : 'brighter'} than its 90-day norm`];
  }
  if (f === 'VIX_level') return [DRV.VIX, `at ${Math.exp(v).toFixed(1)}`];
  if (f === 'VIX_chg5') return [DRV.VIX, `${pct(v)} over 5 days`];
  if ((m = /^(\w+)_ret(\d)$/.exec(f))) return [DRV[m[1]] ?? m[1], `${pct(v)} over ${m[2] === '1' ? 'the last day' : '5 days'}`];
  if ((m = /^ret_(\d+)$/.exec(f))) return [`Its own ${m[1]}-day move`, `${Math.abs(v).toFixed(1)}x a typical ${v < 0 ? 'fall' : 'rise'}`];
  if (f === 'trend_200') return ['200-day trend line', `${pct(v)} ${v < 0 ? 'below' : 'above'}`.replace(/[+\u2212]/, '')];
  if (f === 'ema_cross') return ['20-day against 50-day average', v < 0 ? 'short-term trend below' : 'short-term trend above'];
  if (f === 'adx') return ['Trend strength (ADX)', v.toFixed(0)];
  if (f === 'atr_pct') return ['Average daily range (ATR)', `${(v * 100).toFixed(1)}% of price`];
  if ((m = /^range_(\d+)$/.exec(f))) return [`Place in its ${m[1]}-day range`, `${Math.round(v * 100)}% of the way up`];
  if ((m = /^vol_(\w+)$/.exec(f))) return ['Recent volatility', `${(Math.exp(v) * 100).toFixed(1)}% a day`];
  return [f, String(v)];
}

/* ---- drawing ---- */
const ticks = (lo, hi, n = 4) => { const s0 = (hi - lo || 1) / n; const mag = 10 ** Math.floor(Math.log10(s0));
  const st = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= s0); const out = [];
  for (let v = Math.ceil(lo / st) * st; v <= hi + 1e-9; v += st) out.push(Number(v.toFixed(10))); return out; };
const path = (pts) => pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('');

function drawPrice(host, d) {
  const n = { '3m': 63, '1y': 252, '5y': 1260, all: 1e9 }[M.range]; const s = d.series.slice(-n); if (s.length < 2) { host.innerHTML = '<div class="none">No prices yet.</div>'; return; }
  const W = host.clientWidth || 700; const top = 210; const gap = 26; const low = 78; const HT = top + gap + low + 24; const R = 58;
  const fc = d.forecasts.slice().sort((a, b) => a.horizon - b.horizon); const ahead = M.range === '3m' || M.range === '1y' ? 20 : 0;
  const x = (i) => (i / (s.length - 1 + ahead)) * (W - R);
  const vals = s.map((p) => p[1]).concat(ahead ? fc.flatMap((f) => [f.lo, f.hi]) : []); let lo = Math.min(...vals); let hi = Math.max(...vals); const pad = (hi - lo) * 0.06; lo -= pad; hi += pad;
  const y = (v) => (1 - (v - lo) / (hi - lo)) * top; const mid = top + gap + low / 2; const my = (z) => mid - Math.max(-2, Math.min(2, z)) * (low / 4);
  const last = s.length - 1; const acc = css('--accent'); const w = Math.max(1, (W - R) / (s.length + ahead) - (s.length < 300 ? 1 : 0));
  const cone = ahead && fc.length ? `<path d="${path([[x(last), y(s[last][1])], ...fc.map((f) => [x(last + f.horizon), y(f.hi)]), ...fc.slice().reverse().map((f) => [x(last + f.horizon), y(f.lo)])])}Z" fill="${acc}" opacity=".2"/>` : '';
  const nl = Math.max(2, Math.min(6, Math.floor(W / 110))); const lab = Array.from({ length: nl }, (_, i) => Math.round((i * last) / (nl - 1)));
  host.innerHTML = `<svg viewBox="0 0 ${W} ${HT}" height="${HT}" role="img" aria-label="${esc(d.name)} price above, news mood below"><defs><linearGradient id="mkg" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="${acc}" stop-opacity=".24"/><stop offset="1" stop-color="${acc}" stop-opacity="0"/></linearGradient></defs>
    ${ticks(lo, hi).map((v) => `<line class="g" x1="0" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text x="${W - R + 8}" y="${y(v) + 4}">${price(v)}</text>`).join('')}
    <path d="${path(s.map((p, i) => [x(i), y(p[1])]))}L${x(last)},${top}L0,${top}Z" fill="url(#mkg)"/>${cone}
    <path d="${path(s.map((p, i) => [x(i), y(p[1])]))}" fill="none" stroke="${acc}" stroke-width="1.8" stroke-linejoin="round"/>
    <circle cx="${x(last)}" cy="${y(s[last][1])}" r="4" fill="${acc}" stroke="${css('--bg')}" stroke-width="2"/>
    <line class="g" x1="0" x2="${W - R}" y1="${mid}" y2="${mid}"/><text x="${W - R + 8}" y="${mid - 14}">brighter</text><text x="${W - R + 8}" y="${mid + 22}">gloomier</text>
    ${s.map((p, i) => (p[2] == null ? '' : `<rect x="${(x(i) - w / 2).toFixed(1)}" width="${w.toFixed(1)}" y="${Math.min(mid, my(p[2])).toFixed(1)}" height="${Math.max(0.5, Math.abs(my(p[2]) - mid)).toFixed(1)}" fill="${css(p[2] < 0 ? '--down' : '--up')}" opacity=".75"/>`)).join('')}
    ${lab.map((i, k, a) => `<text x="${x(i)}" y="${HT - 4}" text-anchor="${k === 0 ? 'start' : k === a.length - 1 && !ahead ? 'end' : 'middle'}">${new Date(`${s[i][0]}T12:00Z`).toLocaleDateString('en-ZA', { month: 'short', year: '2-digit' })}</text>`).join('')}
    <line id="mk-x" y1="0" y2="${top + gap + low}" stroke="${css('--ink-3')}" stroke-dasharray="3 4" visibility="hidden"/></svg>`;
  const svg = host.firstElementChild; const line = svg.querySelector('#mk-x');
  svg.addEventListener('pointermove', (e) => {
    const i = Math.round(((e.clientX - svg.getBoundingClientRect().left) / (W - R)) * (s.length - 1 + ahead)); if (i < 0 || i > last) { M.hideTip(); line.setAttribute('visibility', 'hidden'); return; }
    line.setAttribute('x1', x(i)); line.setAttribute('x2', x(i)); line.setAttribute('visibility', 'visible');
    M.showTip(e, `<b>${day(s[i][0], true)}</b><br>${esc(d.name)}: ${price(s[i][1])}<br>News mood: ${s[i][2] == null ? 'no reading' : `${moodWords(s[i][2])[0].toLowerCase()} (${s[i][2].toFixed(1)})`}`);
  });
  svg.addEventListener('pointerleave', () => { M.hideTip(); line.setAttribute('visibility', 'hidden'); });
}

function drawLags(host, p) {
  const W = host.clientWidth || 420; const HT = 210; const R = 40; const m = Math.max(0.1, p.threshold * 1.5, ...p.rho.map(Math.abs)); const mid = 92; const y = (v) => mid - (v / m) * 84; const step = (W - R) / p.lags.length;
  host.innerHTML = `<svg viewBox="0 0 ${W} ${HT}" height="${HT}" role="img" aria-label="Correlation at each lead and lag">
    <rect x="0" width="${W - R}" y="${y(p.threshold)}" height="${y(-p.threshold) - y(p.threshold)}" fill="${css('--ink-3')}" opacity=".13"/>
    ${[-p.threshold, 0, p.threshold].map((v) => `<text x="${W - R + 6}" y="${y(v) + 4}">${v === 0 ? '0' : v.toFixed(2).replace('-', '\u2212')}</text>`).join('')}<line class="g" x1="0" x2="${W - R}" y1="${mid}" y2="${mid}"/>
    ${p.lags.map((l, i) => { const v = p.rho[i]; const real = Math.abs(v) > p.threshold; return `<rect data-i="${i}" x="${i * step + 2}" width="${Math.max(2, step - 4)}" y="${Math.min(mid, y(v))}" height="${Math.max(1, Math.abs(y(v) - mid))}" rx="2" fill="${real ? css('--accent') : css('--ink-3')}" opacity="${real ? 1 : 0.45}"/>`; }).join('')}
    ${[-10, -5, 0, 5, 10].map((l) => `<text x="${(l + 10) * step + step / 2}" y="${HT - 20}" text-anchor="middle">${l === 0 ? 'same day' : Math.abs(l)}</text>`).join('')}
    <text x="0" y="${HT - 3}">\u2190 market moves first</text><text x="${W - R}" y="${HT - 3}" text-anchor="end">news moves first \u2192</text></svg>`;
  host.querySelectorAll('rect[data-i]').forEach((r) => { const i = Number(r.dataset.i); const l = p.lags[i];
    r.addEventListener('pointermove', (e) => M.showTip(e, `<b>${l === 0 ? 'Same day' : `${l > 0 ? 'News' : 'Market'} ${Math.abs(l)} day${Math.abs(l) > 1 ? 's' : ''} ahead`}</b><br>Correlation ${p.rho[i].toFixed(3)}`)); r.addEventListener('pointerleave', () => M.hideTip()); });
}

function drawRolling(host, s) {
  if (s.length < 2) { host.innerHTML = '<div class="none">Not enough history yet.</div>'; return; }
  const W = host.clientWidth || 420; const HT = 210; const R = 40; const y = (v) => 92 - (v / 0.5) * 84; const x = (i) => (i / (s.length - 1)) * (W - R); const c = css('--accent');
  host.innerHTML = `<svg viewBox="0 0 ${W} ${HT}" height="${HT}" role="img" aria-label="Correlation over time">${[-0.4, -0.2, 0, 0.2, 0.4].map((v) => `<line class="g" x1="0" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text x="${W - R + 6}" y="${y(v) + 4}">${String(v).replace('-', '\u2212')}</text>`).join('')}
    <path d="${path(s.map((p, i) => [x(i), y(Math.max(-0.5, Math.min(0.5, p.rho)))]))}" fill="none" stroke="${c}" stroke-width="1.6"/>
    ${[0, 0.33, 0.66, 1].map((q, k) => { const i = Math.round(q * (s.length - 1)); return `<text x="${x(i)}" y="${HT - 20}" text-anchor="${k === 0 ? 'start' : k === 3 ? 'end' : 'middle'}">${s[i].day.slice(0, 4)}</text>`; }).join('')}</svg>`;
}

/* ---- the screen ---- */
const seg = (items, on, key, label) => `<div class="seg" role="group" aria-label="${label}">${items.map(([v, t]) => `<button data-${key}="${v}" class="${String(v) === String(on) ? 'on' : ''}" aria-pressed="${String(v) === String(on)}">${t}</button>`).join('')}</div>`;

function render() {
  const d = M.data;
  $('mk-symbol').innerHTML = d.markets.map((m) => `<button data-s="${m.symbol}" class="${m.symbol === M.symbol ? 'on' : ''}" aria-pressed="${m.symbol === M.symbol}">${esc(m.short)}</button>`).join('');
  const f = d.forecasts.find((x) => x.horizon === M.horizon);
  if (!d.as_of || !f) { $('mk-body').innerHTML = '<section class="card"><div class="none">No forecast yet. Run <code>npm run market</code> once; after that the daily job keeps it current.</div></section>'; return; }
  const v = (kind, h = M.horizon) => d.verdicts.find((x) => x.kind === kind && x.horizon === h);
  const dir = v('direction'); const rng = v('range'); const mood = moodWords(d.mood_now);
  const topic = d.links.find((l) => l.topic === M.topic) ?? d.links.slice().sort((a, b) => a.profile.p - b.profile.p || Math.abs(b.profile.best_rho) - Math.abs(a.profile.best_rho))[0];
  const p = topic?.profile; const real = p && p.p < 0.05;
  const rangeText = `${price(f.lo)} \u2013 ${price(f.hi)}`;
  const lead = p && (p.best_lag === 0 ? 'on the same day' : `with the ${p.best_lag > 0 ? 'news' : 'market'} ${Math.abs(p.best_lag)} day${Math.abs(p.best_lag) > 1 ? 's' : ''} ahead`);
  const done = d.track.filter((t) => t.outcome_day); const inside = done.filter((t) => t.inside_range).length;

  $('mk-body').innerHTML = `<div class="pane-single" style="display:grid">
  <section class="hero">
    <div class="card hero-main"><div class="label">Likely range, ${H[M.horizon]}</div><div class="big" style="--n:${rangeText.length}">${rangeText}</div>
      <div class="sub">Built to hold 8 times in 10. In testing it held ${Math.round(100 * (f.range_model === 'base' ? rng.detail.base_coverage : rng.detail.coverage))}% of the time, and ${Math.round(100 * (f.range_model === 'base' ? rng.detail.base_holdout_coverage : rng.detail.holdout_coverage))}% over the last year.</div></div>
    <div class="card hero-dir"><div class="label">Direction, ${H[M.horizon]}</div>${dir.passed
    ? `<div class="mid" style="--n:12">${Math.round(100 * f.p_up)}% up</div><div class="sub">Usual share of rises: ${Math.round(100 * f.p_base)}%</div>`
    : `<div class="mid" style="--n:12">No signal</div><div class="sub">No model beat the usual ${Math.round(100 * f.p_base)}% share of rises.</div>`}</div>
    <div class="card"><div class="label">News mood</div><div class="mid" style="--n:${mood[0].length}">${mood[0]}</div><div class="sub">${mood[1]}. ${d.mood_as_of ? `To ${day(d.mood_as_of)}.` : ''}</div></div>
    <div class="card"><div class="label">Last close</div><div class="mid" style="--n:${price(f.close).length}">${price(f.close)}</div><div class="sub">${day(f.made_on, true)}</div></div>
  </section>

  <section class="card"><div class="card-head"><div><h2>${esc(d.name)} and the news</h2><p>Price above, mood of ${d.mood_topic === 'World news' ? 'world' : 'South African'} news below.</p></div>
    <div class="row" style="display:flex;gap:8px;flex-wrap:wrap">${seg([[1, '1 day'], [5, '1 week'], [20, '1 month']], M.horizon, 'h', 'Forecast length')}${seg([['3m', '3M'], ['1y', '1Y'], ['5y', '5Y'], ['all', 'All']], M.range, 'r', 'Chart range')}</div></div>
    <div class="mk-chart" id="mk-price"></div>
    <div class="mk-legend"><span><i style="background:var(--accent)"></i>Price</span>${M.range === '3m' || M.range === '1y' ? '<span><i style="background:var(--accent);opacity:.35;height:9px"></i>Likely range, next month</span>' : ''}<span><i style="background:var(--up)"></i>Brighter than usual</span><span><i style="background:var(--down)"></i>Gloomier than usual</span></div></section>

  ${p ? `<section class="card"><div class="card-head"><div><h2>Do they move together?</h2><p>${real
    ? `Yes, ${Math.abs(p.best_rho) < 0.1 ? 'but only faintly' : 'to a degree'}. The strongest link for ${esc(topic.label.toLowerCase().replace('south african', 'South African').replace("xnith's", "Xnith's"))} is ${p.best_rho.toFixed(2).replace('-', '\u2212')}, ${lead}, where 1 would be perfect. Chance alone does this well ${chanceOf(p.p)} of the time.`
    : `Not that we can show. The strongest link for ${esc(topic.label.toLowerCase().replace('south african', 'South African').replace("xnith's", "Xnith's"))} is ${p.best_rho.toFixed(2).replace('-', '\u2212')}, where 1 would be perfect, and ${p.p > 0.5 ? 'that is no more than chance produces' : `chance alone does that well ${chanceOf(p.p)} of the time`}.`}</p></div></div>
    <div class="chips" style="margin-bottom:16px">${d.links.map((l) => `<button class="chip ${l.topic === topic.topic ? 'is-on' : ''}" data-t="${l.topic}" aria-pressed="${l.topic === topic.topic}">${esc(l.label)}</button>`).join('')}</div>
    <div class="mk-two"><div><div class="label" style="margin-bottom:10px">Which moves first, in trading days</div><div class="mk-chart" id="mk-lags"></div><div class="mk-legend"><span><i style="background:var(--accent)"></i>Beats chance</span><span><i style="background:var(--ink-3);opacity:.3;height:9px"></i>What chance produces</span></div></div>
    <div><div class="label" style="margin-bottom:10px">Same-day link over time, 120 days at a time</div><div class="mk-chart" id="mk-roll"></div></div></div></section>` : ''}

  <section class="card"><div class="card-head"><div><h2>Which forecasts earned their place</h2><p>Wallee's rule: a model is used only if it beats the simple baseline over the whole history, in both halves of it, and over the last year, which it never trained on or was chosen by.</p></div></div>
    ${[1, 5, 20].flatMap((h) => ['range', 'direction'].map((k) => { const x = v(k, h); if (!x) return ''; const s = x.detail.skills[x.model]; const nw = x.detail.news;
    return `<div class="imp"><b>${HN[h]}</b><span class="verdict ${x.passed ? 'yes' : 'no'}">${k === 'range' ? 'Range' : 'Direction'}: ${x.passed ? 'in use' : 'baseline'}</span>
      <div class="imp-why">${esc(x.model_label)}. <span class="muted">${esc(x.reason)}</span><br><span class="muted">${x.detail.news_helps ? 'Adding news improved it slightly.' : nw.skill > 0 ? 'Adding news helped slightly, within luck.' : 'Adding news did not improve it.'}</span></div>
      <div class="imp-score">Error against baseline<br><b>${pct(-s.skill)}</b> in testing, <b>${pct(-s.holdout)}</b> last year</div></div>`; })).join('')}</section>

  <div class="mk-two">
    <section class="card"><div class="card-head"><div><h2>What the model is reading</h2><p>${dir.passed ? 'The biggest pushes on direction today.' : 'The biggest pushes on direction today. For interest only, since direction did not pass.'}</p></div></div>
      ${(() => { const mx = Math.max(...f.drivers.map((x) => Math.abs(x.effect)), 1e-9); return f.drivers.map((x) => { const [a, b] = driverWords(x); const w = (Math.abs(x.effect) / mx) * 50; const up = x.effect > 0;
    return `<div class="mk-drv"><span>${esc(a)}<small>${esc(b)}</small></span><span class="mk-bar"><i style="background:var(${up ? '--up' : '--down'});width:${w}%;${up ? 'left:50%' : `right:50%`}"></i></span><em class="${up ? 'up' : 'down'}">${up ? 'Up' : 'Down'}</em></div>`; }).join(''); })()}</section>
    <section class="card"><div class="card-head"><div><h2>Track record</h2><p>${done.length ? `${inside} of ${done.length} finished forecasts stayed inside their range.` : 'Every forecast is saved when it is made and can never be edited. Results appear here as each one falls due.'}</p></div></div>
      ${d.track.slice(0, 9).map((t) => `<div class="mk-drv"><span>${HN[t.horizon]} from ${day(t.made_on)}<small>${price(t.lo)} \u2013 ${price(t.hi)}</small></span><span style="text-align:right">${t.outcome_day ? price(t.outcome_close) : ''}</span><em class="${t.outcome_day ? (t.inside_range ? 'up' : 'down') : 'muted'}">${t.outcome_day ? (t.inside_range ? 'Inside' : 'Outside') : 'Waiting'}</em></div>`).join('')}</section>
  </div>
  <p class="mk-foot">A statistical estimate from public data, not financial advice.${d.set_aside.length ? ` ${d.set_aside.length} bad price${d.set_aside.length > 1 ? 's' : ''} in the free feed ${d.set_aside.length > 1 ? 'were' : 'was'} left out (${d.set_aside.map((b) => day(b.day, true)).join(', ')}).` : ''}</p></div>`;
  drawPrice($('mk-price'), d); if (p) { drawLags($('mk-lags'), p); drawRolling($('mk-roll'), topic.rolling); }
}
