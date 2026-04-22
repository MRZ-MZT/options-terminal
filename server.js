require('dotenv').config();

const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

// ---------------------------------------------------------------------------
// Sanitise ANTHROPIC_API_KEY once at boot — strip ANY whitespace/CRLF that a
// Windows .env file may have silently added (these cause `invalid x-api-key`).
// ---------------------------------------------------------------------------
const ANTHROPIC_API_KEY = (process.env.ANTHROPIC_API_KEY || '')
  .trim()
  .replace(/[\r\n\s\t]/g, '');
console.log(
  '[BOOT] Anthropic key:',
  ANTHROPIC_API_KEY && ANTHROPIC_API_KEY.length >= 30
    ? `OK ${ANTHROPIC_API_KEY.slice(0, 15)}... (len=${ANTHROPIC_API_KEY.length})`
    : 'MISSING / INVALID'
);

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ============================================================================
// Yahoo HTTP helpers — browser-looking headers are MANDATORY.
// Without Referer/Origin Yahoo returns 401/429 on v7/quote.
// ============================================================================
const YAHOO_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept-Encoding': 'gzip, deflate, br',
  Referer: 'https://finance.yahoo.com/',
  Origin: 'https://finance.yahoo.com',
};

async function yahooFetch(url, extraHeaders = {}) {
  const res = await fetch(url, {
    headers: { ...YAHOO_HEADERS, ...extraHeaders },
  });
  if (!res.ok) {
    throw new Error(`Yahoo ${res.status} ${url}`);
  }
  return res.json();
}

// --------------------------------------------------------------------------
// Crumb + cookie session for Yahoo's "authenticated" endpoints
// (options chain / quoteSummary). Cached for 30 minutes.
// --------------------------------------------------------------------------
let crumbSession = null;

async function getCrumb() {
  if (crumbSession && crumbSession.expires > Date.now()) return crumbSession;
  const seed = await fetch('https://fc.yahoo.com/', {
    headers: YAHOO_HEADERS,
    redirect: 'manual',
  }).catch(() => null);

  let cookie = '';
  if (seed) {
    const raw = seed.headers.get('set-cookie') || '';
    cookie = raw
      .split(/,(?=[^ ]+=)/)
      .map((c) => c.split(';')[0].trim())
      .filter(Boolean)
      .join('; ');
  }

  const crumbRes = await fetch(
    'https://query1.finance.yahoo.com/v1/test/getcrumb',
    { headers: { ...YAHOO_HEADERS, Cookie: cookie } }
  );
  const crumb = (await crumbRes.text()).trim();
  if (!crumb || crumb.includes('Invalid') || crumb.length > 32) {
    throw new Error(`Failed to acquire Yahoo crumb (${crumbRes.status})`);
  }
  crumbSession = { cookie, crumb, expires: Date.now() + 30 * 60_000 };
  return crumbSession;
}

async function yahooFetchAuth(baseUrl) {
  try {
    const { cookie, crumb } = await getCrumb();
    const sep = baseUrl.includes('?') ? '&' : '?';
    const url = `${baseUrl}${sep}crumb=${encodeURIComponent(crumb)}`;
    return await yahooFetch(url, { Cookie: cookie });
  } catch (err) {
    crumbSession = null;
    throw err;
  }
}

// ============================================================================
// In-memory 60-second TTL cache.
// ============================================================================
const CACHE_TTL_MS = 60_000;
const cache = new Map();

function cached(key, ttl, loader) {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.expires > now) return hit.promise;
  const promise = loader().catch((err) => {
    cache.delete(key);
    throw err;
  });
  cache.set(key, { promise, expires: now + ttl });
  return promise;
}

// ============================================================================
// Hardcoded macro calendar (FOMC / ECB / CPI / NFP).
// ============================================================================
const FOMC_DATES = [
  { date: '2026-05-07', event: 'FOMC' },
  { date: '2026-06-18', event: 'FOMC' },
  { date: '2026-07-30', event: 'FOMC' },
  { date: '2026-09-17', event: 'FOMC' },
  { date: '2026-11-05', event: 'FOMC' },
  { date: '2026-12-17', event: 'FOMC' },
];
const ECB_DATES = [
  { date: '2026-04-17', event: 'ECB' },
  { date: '2026-06-05', event: 'ECB' },
  { date: '2026-07-23', event: 'ECB' },
  { date: '2026-09-10', event: 'ECB' },
  { date: '2026-10-29', event: 'ECB' },
  { date: '2026-12-17', event: 'ECB' },
];
const CPI_DATES = [
  { date: '2026-05-13', event: 'CPI' },
  { date: '2026-06-11', event: 'CPI' },
  { date: '2026-07-14', event: 'CPI' },
  { date: '2026-08-12', event: 'CPI' },
  { date: '2026-09-10', event: 'CPI' },
  { date: '2026-10-14', event: 'CPI' },
  { date: '2026-11-12', event: 'CPI' },
  { date: '2026-12-10', event: 'CPI' },
];
const NFP_DATES = [
  { date: '2026-05-01', event: 'NFP' },
  { date: '2026-06-05', event: 'NFP' },
  { date: '2026-07-02', event: 'NFP' },
  { date: '2026-08-07', event: 'NFP' },
  { date: '2026-09-04', event: 'NFP' },
  { date: '2026-10-02', event: 'NFP' },
  { date: '2026-11-06', event: 'NFP' },
  { date: '2026-12-04', event: 'NFP' },
];

// Peer groups for the earnings radar. Keyed by the main symbol; `default`
// is used when the symbol isn't explicitly mapped.
const PEERS = {
  ASML: ['AMAT', 'LRCX', 'KLAC', 'INTC', 'TSM'],
  NVDA: ['AMD', 'INTC', 'QCOM', 'AVGO', 'MU'],
  AMZN: ['MSFT', 'GOOGL', 'META', 'NFLX'],
  AAPL: ['MSFT', 'GOOGL', 'META', 'AMZN'],
  META: ['GOOGL', 'SNAP', 'PINS', 'AMZN', 'MSFT'],
  GOOGL: ['META', 'MSFT', 'AMZN', 'NFLX'],
  MSFT: ['GOOGL', 'META', 'AMZN', 'ORCL', 'SAP'],
  TSLA: ['GM', 'F', 'RIVN', 'NIO', 'BMW.DE'],
  JPM: ['BAC', 'GS', 'MS', 'C', 'WFC'],
  default: [],
};

function peersFor(symbol) {
  const s = (symbol || '').toUpperCase();
  return PEERS[s] || PEERS.default;
}

function daysUntil(dateStr) {
  const target = new Date(dateStr + 'T12:00:00Z').getTime();
  return Math.ceil((target - Date.now()) / 86400000);
}
function nextEventFrom(list) {
  const future = list
    .map((e) => ({ ...e, daysUntil: daysUntil(e.date) }))
    .filter((e) => e.daysUntil >= 0)
    .sort((a, b) => a.daysUntil - b.daysUntil);
  return future[0] || null;
}
function eventsWithinDays(list, maxDays) {
  return list
    .map((e) => ({ ...e, daysUntil: daysUntil(e.date) }))
    .filter((e) => e.daysUntil >= 0 && e.daysUntil <= maxDays)
    .sort((a, b) => a.daysUntil - b.daysUntil);
}

// ============================================================================
// v7/finance/quote — REAL-TIME price (canonical source).
// Returns regularMarketPrice (not chartPreviousClose!).
// ============================================================================
async function fetchLiveQuote(symbols) {
  const list = Array.isArray(symbols) ? symbols : [symbols];
  const fields = [
    'regularMarketPrice',
    'regularMarketChange',
    'regularMarketChangePercent',
    'regularMarketVolume',
    'regularMarketDayHigh',
    'regularMarketDayLow',
    'regularMarketPreviousClose',
    'regularMarketTime',
    'fiftyTwoWeekHigh',
    'fiftyTwoWeekLow',
    'trailingPE',
    'forwardPE',
    'marketCap',
    'beta',
    'shortRatio',
    'earningsTimestamp',
    'earningsTimestampStart',
    'epsTrailingTwelveMonths',
    'epsForward',
    'shortName',
    'longName',
    'currency',
    'exchange',
    'marketState',
  ].join(',');
  const url =
    `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(
      list.join(',')
    )}&fields=${fields}`;

  // v7/quote has gone auth-only on most Yahoo edges — try crumb'd path first,
  // fall back to un-authed if that somehow works.
  let json;
  try {
    json = await yahooFetchAuth(url);
  } catch (_) {
    json = await yahooFetch(url);
  }
  const results = json?.quoteResponse?.result || [];
  // Emit explicit [QUOTE] logs so the user can verify we're using v7 real-time
  // prices and not accidentally falling back to chartPreviousClose anywhere.
  for (const q of results) {
    if (q?.regularMarketPrice != null) {
      console.log(
        `[QUOTE] ${q.symbol}: $${Number(q.regularMarketPrice).toFixed(2)} (realtime v7)`
      );
    }
  }
  return results;
}

function normaliseLiveQuote(q) {
  if (!q || q.regularMarketPrice == null) return null;
  const earningsTs =
    q.earningsTimestamp ||
    (Array.isArray(q.earningsTimestampStart) && q.earningsTimestampStart[0]) ||
    null;
  const nextEarnings = earningsTs
    ? new Date(earningsTs * 1000).toISOString().slice(0, 10)
    : null;
  const daysToEarnings =
    earningsTs != null
      ? Math.ceil((earningsTs * 1000 - Date.now()) / 86400000)
      : null;
  return {
    symbol: q.symbol,
    name: q.longName || q.shortName || q.symbol,
    price: q.regularMarketPrice,
    change: q.regularMarketChange ?? null,
    changePct: q.regularMarketChangePercent ?? null,
    volume: q.regularMarketVolume ?? null,
    dayHigh: q.regularMarketDayHigh ?? null,
    dayLow: q.regularMarketDayLow ?? null,
    prevClose: q.regularMarketPreviousClose ?? null,
    fiftyTwoHigh: q.fiftyTwoWeekHigh ?? null,
    fiftyTwoLow: q.fiftyTwoWeekLow ?? null,
    pe: q.trailingPE ?? null,
    forwardPE: q.forwardPE ?? null,
    marketCap: q.marketCap ?? null,
    beta: q.beta ?? null,
    shortRatio: q.shortRatio ?? null,
    eps: q.epsTrailingTwelveMonths ?? null,
    currency: q.currency || null,
    exchange: q.exchange || null,
    marketState: q.marketState || null,
    timestamp: q.regularMarketTime || Math.floor(Date.now() / 1000),
    nextEarnings,
    daysToEarnings,
  };
}

// ============================================================================
// v8/chart — ONLY for historical OHLCV (realized vol + technicals).
// Never use as the source for current spot price.
// ============================================================================
function parseChartSeries(json) {
  const result = json?.chart?.result?.[0];
  if (!result) return null;
  const ts = result.timestamp || [];
  const q = result.indicators?.quote?.[0] || {};
  const out = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open?.[i];
    const h = q.high?.[i];
    const l = q.low?.[i];
    const c = q.close?.[i];
    const v = q.volume?.[i];
    if (c == null || h == null || l == null) continue;
    const dt = new Date(ts[i] * 1000);
    const dd = String(dt.getUTCDate()).padStart(2, '0');
    const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
    out.push({
      t: ts[i] * 1000,
      date: dt.toISOString().slice(0, 10), // YYYY-MM-DD (unchanged for backward compat)
      dateEu: `${dd}/${mm}`,                // European DD/MM for chart labels
      o: o ?? c,
      h,
      l,
      c,
      v: v ?? 0,
    });
  }
  return out;
}

// ============================================================================
// Options chain — ATM implied vol + next expiration.
// ============================================================================
async function fetchOptions(symbol) {
  const url = `https://query1.finance.yahoo.com/v7/finance/options/${encodeURIComponent(
    symbol
  )}`;
  const json = await yahooFetchAuth(url);
  const r = json?.optionChain?.result?.[0];
  if (!r) return null;

  const spot = r.quote?.regularMarketPrice;
  const opts = r.options?.[0];
  if (!opts || spot == null) return null;

  const nearestStrike = (arr) =>
    arr && arr.length
      ? arr.reduce((best, o) =>
          Math.abs(o.strike - spot) < Math.abs(best.strike - spot) ? o : best
        )
      : null;

  const callATM = nearestStrike(opts.calls || []);
  const putATM = nearestStrike(opts.puts || []);
  const ivs = [callATM?.impliedVolatility, putATM?.impliedVolatility].filter(
    (x) => x != null && x > 0
  );
  const atmIv = ivs.length ? ivs.reduce((a, b) => a + b, 0) / ivs.length : null;

  return {
    expiration: opts.expirationDate,
    atmStrike: callATM?.strike ?? putATM?.strike ?? null,
    atmIv,
    callATM: callATM && {
      strike: callATM.strike, lastPrice: callATM.lastPrice,
      bid: callATM.bid, ask: callATM.ask,
      iv: callATM.impliedVolatility, delta: callATM.delta ?? null,
      volume: callATM.volume, openInterest: callATM.openInterest,
    },
    putATM: putATM && {
      strike: putATM.strike, lastPrice: putATM.lastPrice,
      bid: putATM.bid, ask: putATM.ask,
      iv: putATM.impliedVolatility, delta: putATM.delta ?? null,
      volume: putATM.volume, openInterest: putATM.openInterest,
    },
  };
}

// ============================================================================
// Quote endpoint — real-time live + options IV/IVR + historical realized vol.
// ============================================================================
async function buildQuote(symbol) {
  // 1. Real-time price / fundamentals (v7/quote).
  const rows = await fetchLiveQuote(symbol).catch(() => []);
  const live = normaliseLiveQuote(rows[0]);
  if (!live) throw new Error(`No live quote data for ${symbol}`);

  // 2. Historical chart (1 year of daily closes) for realized vol + IVR proxy.
  let series = [];
  try {
    const chartUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
      symbol
    )}?interval=1d&range=1y`;
    const chartJson = await yahooFetch(chartUrl);
    series = parseChartSeries(chartJson) || [];
  } catch (_) {
    series = [];
  }
  const closes = series.map((d) => d.c);
  const realizedVol52w = annualisedRealizedVol(closes);
  const rvSeries = rollingRealizedVol(closes, 20);

  // 3. Options chain (best effort).
  const options = await fetchOptions(symbol).catch(() => null);
  const atmIvPct = options?.atmIv != null ? options.atmIv * 100 : null;

  // IV Rank approximation vs rolling 20d realized vol (last ~3 months).
  let ivRank = null;
  if (atmIvPct != null && rvSeries.length > 20) {
    const recent = rvSeries.slice(-90);
    const below = recent.filter((v) => v < atmIvPct).length;
    ivRank = Math.round((below / recent.length) * 100);
  }

  return {
    ...live,
    realizedVol:
      realizedVol52w != null ? +(realizedVol52w * 100).toFixed(2) : null,
    atmIv: atmIvPct != null ? +atmIvPct.toFixed(2) : null,
    ivRank,
    nextExpiration: options?.expiration
      ? new Date(options.expiration * 1000).toISOString().slice(0, 10)
      : null,
    fundamentalsAvailable: live.pe != null || live.marketCap != null,
    optionsAvailable: !!options,
  };
}

// ============================================================================
// Technical indicators (+ rsi/price/sma series for charting).
// ============================================================================
function sma(values, period) {
  if (values.length < period) return null;
  const slice = values.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / period;
}
function smaSeriesFn(values, period) {
  const out = [];
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out.push(sum / period);
    else out.push(null);
  }
  return out;
}
function stddev(values) {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance =
    values.reduce((a, b) => a + (b - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}
function annualisedRealizedVol(closes) {
  if (!closes || closes.length < 10) return null;
  const rets = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 5) return null;
  return stddev(rets) * Math.sqrt(252);
}
function rollingRealizedVol(closes, window) {
  if (!closes || closes.length < window + 1) return [];
  const out = [];
  const rets = [];
  for (let i = 1; i < closes.length; i++) {
    rets.push(closes[i - 1] > 0 ? Math.log(closes[i] / closes[i - 1]) : 0);
  }
  for (let i = 0; i + window <= rets.length; i++) {
    const slice = rets.slice(i, i + window);
    out.push(stddev(slice) * Math.sqrt(252) * 100);
  }
  return out;
}
// Wilder's RSI — returns a full series aligned with the `closes` array.
// The first `period` points will be null (insufficient lookback).
function rsiSeriesFn(closes, period = 14) {
  const n = closes.length;
  const out = new Array(n).fill(null);
  if (n < period + 1) return out;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gains += d;
    else losses -= d;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < n; i++) {
    const d = closes[i] - closes[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}
function atr(series, period = 14) {
  if (series.length < period + 1) return null;
  const trs = [];
  for (let i = 1; i < series.length; i++) {
    const cur = series[i];
    const prev = series[i - 1];
    trs.push(
      Math.max(
        cur.h - cur.l,
        Math.abs(cur.h - prev.c),
        Math.abs(cur.l - prev.c)
      )
    );
  }
  let a = trs.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < trs.length; i++) {
    a = (a * (period - 1) + trs[i]) / period;
  }
  return a;
}

async function buildTechnicals(symbol) {
  // Fetch the historical chart AND the real-time quote in parallel.
  // Chart is used ONLY for historical series (RSI/SMA/vol/S-R);
  // the current spot price comes exclusively from v7/quote.
  const chartUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    symbol
  )}?interval=1d&range=1y`;
  const [chartJson, liveRows] = await Promise.all([
    yahooFetch(chartUrl),
    fetchLiveQuote(symbol).catch(() => []),
  ]);
  const series = parseChartSeries(chartJson);
  if (!series || series.length < 30) {
    throw new Error(`Not enough historical data for ${symbol}`);
  }
  const closes = series.map((d) => d.c);
  const opens = series.map((d) => d.o);
  const vols = series.map((d) => d.v || 0);
  const dates = series.map((d) => d.date);

  // Real-time price — CANONICAL source.
  // NEVER fall back to closes[last] (that's yesterday's close).
  const livePrice = liveRows?.[0]?.regularMarketPrice;
  if (livePrice == null) {
    throw new Error(`No real-time price available for ${symbol}`);
  }
  const price = livePrice;

  const s20 = sma(closes, 20);
  const s50 = sma(closes, 50);
  const s20Hist = smaSeriesFn(closes, 20);
  const s50Hist = smaSeriesFn(closes, 50);
  const rsiHist = rsiSeriesFn(closes, 14);

  const std20 = stddev(closes.slice(-20));
  const bbUpper = s20 != null ? s20 + 2 * std20 : null;
  const bbLower = s20 != null ? s20 - 2 * std20 : null;
  const bbPosition =
    bbUpper != null && bbLower != null && bbUpper !== bbLower
      ? ((price - bbLower) / (bbUpper - bbLower)) * 100
      : 50;

  const closeN = (n) =>
    closes.length > n ? closes[closes.length - 1 - n] : null;
  const c5 = closeN(5);
  const c20 = closeN(20);
  const mom5d = c5 ? ((price - c5) / c5) * 100 : null;
  const mom20d = c20 ? ((price - c20) / c20) * 100 : null;

  const atr14 = atr(series, 14);
  const atrPct = atr14 != null ? (atr14 / price) * 100 : null;

  const last20 = series.slice(-20);
  const last50 = series.slice(-50);
  const lastBar = series[series.length - 1];
  const support = Math.min(...last20.map((d) => d.l));
  const resistance = Math.max(...last20.map((d) => d.h));
  const support50 = Math.min(...last50.map((d) => d.l));
  const resistance50 = Math.max(...last50.map((d) => d.h));
  const pivotPoint = (lastBar.h + lastBar.l + lastBar.c) / 3;

  const avg = (arr) =>
    arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
  const avgVol5d = avg(vols.slice(-5));
  const avgVol20d = avg(vols.slice(-20));
  const volRatio = avgVol20d ? avgVol5d / avgVol20d : 1;

  let trend = 'sideways';
  if (s20 && s50) {
    if (price > s20 && s20 > s50) trend = 'uptrend';
    else if (price < s20 && s20 < s50) trend = 'downtrend';
  }

  const rsi14 = rsiHist[rsiHist.length - 1];

  // Emit a condensed series for the front-end charts (last ~60 sessions).
  // `date` here is the European DD/MM label used directly as chart tick text.
  const TAIL = 60;
  const start = Math.max(0, series.length - TAIL);
  const chartSeries = [];
  for (let i = start; i < series.length; i++) {
    chartSeries.push({
      date: series[i].dateEu || dates[i],
      dateIso: dates[i],
      close: +closes[i].toFixed(2),
      open: +opens[i].toFixed(2),
      volume: vols[i] || 0,
      up: closes[i] >= opens[i],
      sma20: s20Hist[i] != null ? +s20Hist[i].toFixed(2) : null,
      sma50: s50Hist[i] != null ? +s50Hist[i].toFixed(2) : null,
      rsi: rsiHist[i] != null ? +rsiHist[i].toFixed(2) : null,
    });
  }

  // Rolling 21d realized vol series for the IV-vs-RV chart.
  const rv21 = [];
  for (let i = 0; i < chartSeries.length; i++) {
    const globalIdx = start + i;
    if (globalIdx < 21) {
      rv21.push(null);
      continue;
    }
    const window = closes.slice(globalIdx - 20, globalIdx + 1);
    const rets = [];
    for (let j = 1; j < window.length; j++) {
      if (window[j - 1] > 0) rets.push(Math.log(window[j] / window[j - 1]));
    }
    rv21.push(+(stddev(rets) * Math.sqrt(252) * 100).toFixed(2));
  }
  chartSeries.forEach((d, i) => (d.rv21 = rv21[i]));

  // Parallel series for front-end charts (explicit field names per spec).
  // Dates are European DD/MM format (e.g. '01/04') for chart axis labels.
  const priceSeries = [];
  for (let i = start; i < series.length; i++) {
    priceSeries.push({
      date: series[i].dateEu || dates[i],
      close: +closes[i].toFixed(2),
      high: +series[i].h.toFixed(2),
      low: +series[i].l.toFixed(2),
    });
  }
  const rsiSeries = chartSeries.map((d) => ({ date: d.date, rsi: d.rsi }));
  const volumeSeries = chartSeries.map((d) => ({
    date: d.date, volume: d.volume, isGreen: d.up,
  }));
  const smaSeries = chartSeries.map((d) => ({
    date: d.date, sma20: d.sma20, sma50: d.sma50,
  }));

  // Explicit rolling realized vol series (aligned with chartSeries) for the
  // IV-vs-RV chart. Values are in percent.
  const rvSeriesOut = chartSeries.map((d) => ({
    date: d.date,
    rv: d.rv21 != null ? d.rv21 : null,
  }));

  return {
    symbol,
    price: +price.toFixed(2),
    rsi: rsi14 != null ? +rsi14.toFixed(2) : null,
    sma20: s20 != null ? +s20.toFixed(2) : null,
    sma50: s50 != null ? +s50.toFixed(2) : null,
    vsSma20: s20 ? +(((price - s20) / s20) * 100).toFixed(2) : null,
    vsSma50: s50 ? +(((price - s50) / s50) * 100).toFixed(2) : null,
    mom5d: mom5d != null ? +mom5d.toFixed(2) : null,
    mom20d: mom20d != null ? +mom20d.toFixed(2) : null,
    atr: atr14 != null ? +atr14.toFixed(2) : null,
    atrPct: atrPct != null ? +atrPct.toFixed(2) : null,
    trend,
    volRatio: +volRatio.toFixed(2),
    avgVol5d: Math.round(avgVol5d),
    avgVol20d: Math.round(avgVol20d),
    bbUpper: bbUpper != null ? +bbUpper.toFixed(2) : null,
    bbLower: bbLower != null ? +bbLower.toFixed(2) : null,
    bbPosition: +bbPosition.toFixed(1),
    support: +support.toFixed(2),
    resistance: +resistance.toFixed(2),
    support50: +support50.toFixed(2),
    resistance50: +resistance50.toFixed(2),
    pivotPoint: +pivotPoint.toFixed(2),
    series: chartSeries,
    priceSeries,
    rsiSeries,
    volumeSeries,
    smaSeries,
    rvSeries: rvSeriesOut,
  };
}

// ============================================================================
// Event metadata + upcoming macro calendar (with human-readable descriptions).
// ============================================================================
const EVENT_META = {
  FOMC: {
    description: 'Federal Reserve — decisão de juros dos EUA',
    impact: 'Alta volatilidade esperada. IV costuma expandir 1-2 dias antes e colapsar após a decisão.',
  },
  ECB: {
    description: 'Banco Central Europeu — decisão de juros',
    impact: 'Impacta EUR/USD, DXY e ativos europeus. Pode mover SPX/NDX via correlação cross-asset.',
  },
  CPI: {
    description: 'Consumer Price Index — inflação EUA',
    impact: 'Surpresa altista/baixista reprecifica curva de juros. VIX tende a expandir no pré-release.',
  },
  NFP: {
    description: 'Non-Farm Payrolls — empregos EUA',
    impact: 'Dado macro de maior volatilidade intraday. Movimentos bruscos em DXY, US10Y e S&P.',
  },
};

function macroUpcomingWithMeta(allList, maxDays, contractDTE) {
  return allList
    .map((e) => ({ ...e, daysUntil: daysUntil(e.date) }))
    .filter((e) => e.daysUntil >= 0 && e.daysUntil <= maxDays)
    .sort((a, b) => a.daysUntil - b.daysUntil)
    .map((e) => {
      const [y, m, d] = e.date.split('-');
      const dateEu = `${d}/${m}/${y}`;
      const meta = EVENT_META[e.event] || {};
      return {
        ...e,
        dateEu,
        withinDTE:
          contractDTE != null && contractDTE > 0 && e.daysUntil <= contractDTE,
        description: meta.description || '',
        impact: meta.impact || '',
      };
    });
}

// ============================================================================
// Macro endpoint.
// ============================================================================
async function buildMacro() {
  const symbols = ['^VIX', '^TNX', 'DX-Y.NYB', 'GC=F'];
  const results = {};

  // Fetch the real-time price via v7/quote for accuracy.
  let liveRows = [];
  try {
    liveRows = await fetchLiveQuote(symbols);
  } catch (_) {
    liveRows = [];
  }
  const liveBySym = Object.fromEntries(
    liveRows.map((r) => [r.symbol, r])
  );

  // Fetch a 10-day chart for 5d % change.
  await Promise.all(
    symbols.map(async (s) => {
      try {
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
          s
        )}?interval=1d&range=10d`;
        const json = await yahooFetch(url);
        const series = parseChartSeries(json) || [];
        const closes = series.map((d) => d.c);
        const liveRow = liveBySym[s];
        // CANONICAL spot price: v7/quote only — never fall back to the last
        // chart close, which is always yesterday's data.
        const price = liveRow?.regularMarketPrice ?? null;
        const ref5 = closes[closes.length - 6] ?? closes[0];
        const change5d =
          price != null && ref5 ? ((price - ref5) / ref5) * 100 : null;
        results[s] = {
          price,
          change5d: change5d != null ? +change5d.toFixed(2) : null,
          changePct: liveRow?.regularMarketChangePercent ?? null,
        };
      } catch (err) {
        results[s] = { error: err.message };
      }
    })
  );

  const nextFOMC = nextEventFrom(FOMC_DATES);
  const nextECB = nextEventFrom(ECB_DATES);
  const nextCPI = nextEventFrom(CPI_DATES);
  const nextNFP = nextEventFrom(NFP_DATES);
  const allEvents = [...FOMC_DATES, ...ECB_DATES, ...CPI_DATES, ...NFP_DATES];
  const upcoming = eventsWithinDays(allEvents, 45);
  const upcomingEnriched = macroUpcomingWithMeta(allEvents, 120, null).slice(0, 6);
  const flag = (e) => (e && e.daysUntil <= 7 ? 'proximal' : null);

  return {
    vix: results['^VIX']?.price ?? null,
    vixChange5d: results['^VIX']?.change5d ?? null,
    vixChangeToday: results['^VIX']?.changePct ?? null,
    us10y:
      results['^TNX']?.price != null
        ? +results['^TNX'].price.toFixed(3)
        : null,
    us10yChange5d: results['^TNX']?.change5d ?? null,
    dxy: results['DX-Y.NYB']?.price ?? null,
    dxyChange5d: results['DX-Y.NYB']?.change5d ?? null,
    gold: results['GC=F']?.price ?? null,
    goldChange5d: results['GC=F']?.change5d ?? null,
    nextFOMC: nextFOMC && { ...nextFOMC, proximity: flag(nextFOMC) },
    nextECB: nextECB && { ...nextECB, proximity: flag(nextECB) },
    nextCPI: nextCPI && { ...nextCPI, proximity: flag(nextCPI) },
    nextNFP: nextNFP && { ...nextNFP, proximity: flag(nextNFP) },
    upcoming,
    upcomingEnriched,
  };
}

// Build macro calendar annotated with contract DTE (6 next events).
function getMacroCalendar(contractDTE) {
  const allEvents = [...FOMC_DATES, ...ECB_DATES, ...CPI_DATES, ...NFP_DATES];
  return macroUpcomingWithMeta(allEvents, 365, contractDTE).slice(0, 6);
}

// Fetch a single symbol's earningsTimestamp via v7 quote (cheap + reliable).
async function fetchEarningsFor(symbol) {
  try {
    const [q] = await fetchLiveQuote(symbol);
    if (!q) return { symbol, date: null, daysUntil: null };
    const ts =
      q.earningsTimestamp ||
      (Array.isArray(q.earningsTimestampStart) && q.earningsTimestampStart[0]) ||
      null;
    if (!ts) return { symbol, date: null, daysUntil: null };
    const ms = ts * 1000;
    const dt = new Date(ms);
    const dd = String(dt.getUTCDate()).padStart(2, '0');
    const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const yy = dt.getUTCFullYear();
    return {
      symbol,
      date: `${dd}/${mm}/${yy}`,
      iso: dt.toISOString().slice(0, 10),
      daysUntil: Math.ceil((ms - Date.now()) / 86400000),
    };
  } catch (err) {
    return { symbol, date: null, daysUntil: null, error: err.message };
  }
}

// Earnings radar: own earnings + peers' earnings flagged against contract DTE.
async function getEarningsRadar(symbol, contractDTE) {
  const own = await fetchEarningsFor(symbol);
  const peerList = peersFor(symbol);
  const peerResults = await Promise.all(peerList.map(fetchEarningsFor));
  const isWithin = (d) =>
    d != null && contractDTE != null && contractDTE > 0 && d >= 0 && d <= contractDTE;

  const peers = peerResults
    .filter((p) => p.date)
    .map((p) => ({
      ...p,
      withinDTE: isWithin(p.daysUntil),
      note: isWithin(p.daysUntil)
        ? 'Earnings de peer DENTRO do período — pode causar movimento de setor.'
        : 'Fora do período da opção.',
    }))
    .sort((a, b) => (a.daysUntil ?? 1e9) - (b.daysUntil ?? 1e9));

  return {
    ownEarnings: own.date
      ? {
          symbol,
          date: own.date,
          daysUntil: own.daysUntil,
          withinDTE: isWithin(own.daysUntil),
        }
      : { symbol, date: null, daysUntil: null, withinDTE: false },
    peers,
  };
}

// ============================================================================
// News + keyword sentiment.
// ============================================================================
const POS_WORDS = [
  'beats', 'beat', 'surge', 'surges', 'surged', 'rally', 'rallies', 'soars',
  'soared', 'upgrade', 'upgraded', 'record', 'growth', 'profit', 'strong',
  'bullish', 'outperform', 'gains', 'jumps', 'tops', 'raises',
];
const NEG_WORDS = [
  'miss', 'misses', 'missed', 'plunge', 'plunges', 'plunged', 'fall', 'falls',
  'falling', 'downgrade', 'downgraded', 'lawsuit', 'probe', 'investigation',
  'bearish', 'underperform', 'loss', 'losses', 'drops', 'slumps', 'warns',
  'cuts', 'weak', 'concerns',
];
function scoreSentiment(title) {
  const t = (title || '').toLowerCase();
  let score = 0;
  for (const w of POS_WORDS) if (t.includes(w)) score += 1;
  for (const w of NEG_WORDS) if (t.includes(w)) score -= 1;
  const label = score > 0 ? 'positive' : score < 0 ? 'negative' : 'neutral';
  return { label, score };
}
async function buildNews(symbol) {
  const url =
    `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(
      symbol
    )}&newsCount=12&quotesCount=0&lang=en-US&region=US`;
  const json = await yahooFetch(url);
  const items = (json?.news || []).map((n) => {
    const s = scoreSentiment(n.title);
    return {
      title: n.title,
      publisher: n.publisher,
      link: n.link,
      providerPublishTime: n.providerPublishTime,
      type: n.type,
      relatedTickers: n.relatedTickers || [],
      sentiment: s.label,
      sentimentScore: s.score,
    };
  });
  return { symbol, items };
}

// ============================================================================
// Market strip — v7/quote (real-time) for six indices.
// ============================================================================
async function buildMarket() {
  const symbols = ['^GSPC', '^NDX', '^VIX', 'DX-Y.NYB', 'GC=F', '^TNX'];
  let rows = [];
  try {
    rows = await fetchLiveQuote(symbols);
  } catch (_) {
    rows = [];
  }
  const bySym = Object.fromEntries(rows.map((r) => [r.symbol, r]));
  const quotes = symbols.map((s) => {
    const r = bySym[s];
    if (!r || r.regularMarketPrice == null) return { symbol: s, error: 'no data' };
    return {
      symbol: s,
      name: r.shortName || r.longName || s,
      price: r.regularMarketPrice,
      prevClose: r.regularMarketPreviousClose ?? null,
      change: r.regularMarketChange ?? null,
      changePct: r.regularMarketChangePercent ?? null,
      marketState: r.marketState || null,
      timestamp: r.regularMarketTime || Math.floor(Date.now() / 1000),
    };
  });
  return { quotes, timestamp: Date.now() };
}

// ============================================================================
// Routes.
// ============================================================================
app.get('/api/quote', async (req, res) => {
  const raw = String(req.query.symbol || '').trim().toUpperCase();
  if (!raw) return res.status(400).json({ error: 'symbol required' });
  try {
    const data = await cached(`quote:${raw}`, CACHE_TTL_MS, () => buildQuote(raw));
    res.json(data);
  } catch (err) {
    console.error('[quote]', err.message);
    res.status(502).json({ error: err.message });
  }
});

app.get('/api/technicals', async (req, res) => {
  const raw = String(req.query.symbol || '').trim().toUpperCase();
  if (!raw) return res.status(400).json({ error: 'symbol required' });
  try {
    const data = await cached(`tech:${raw}`, CACHE_TTL_MS, () =>
      buildTechnicals(raw)
    );
    res.json(data);
  } catch (err) {
    console.error('[technicals]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// Arbitrary-range chart data for the Mercado tab timeframe selector. Returns
// a lightweight {t, c, v} series plus the trailing close so the client can
// compute a "% change" pill without a second call.
const CHART_RANGE_MAP = {
  '1d':  { interval: '5m',  range: '1d'  },
  '5d':  { interval: '15m', range: '5d'  },
  '1mo': { interval: '1d',  range: '1mo' },
  '3mo': { interval: '1d',  range: '3mo' },
  '6mo': { interval: '1d',  range: '6mo' },
  'ytd': { interval: '1d',  range: 'ytd' },
  '1y':  { interval: '1d',  range: '1y'  },
  '2y':  { interval: '1wk', range: '2y'  },
  '5y':  { interval: '1wk', range: '5y'  },
};
app.get('/api/chart', async (req, res) => {
  const raw = String(req.query.symbol || '').trim().toUpperCase();
  const range = String(req.query.range || '3mo').toLowerCase();
  if (!raw) return res.status(400).json({ error: 'symbol required' });
  const cfg = CHART_RANGE_MAP[range] || CHART_RANGE_MAP['3mo'];
  const cacheKey = `chart:${raw}:${cfg.range}:${cfg.interval}`;
  try {
    const data = await cached(cacheKey, CACHE_TTL_MS, async () => {
      const url =
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(raw)}` +
        `?interval=${cfg.interval}&range=${cfg.range}&includePrePost=false&events=div%2Csplit`;
      const json = await yahooFetch(url);
      const series = parseChartSeries(json) || [];
      // SMA20 / SMA50 trailing (guarded for short series)
      const closes = series.map((d) => d.c);
      const sma = (p) => {
        if (closes.length < p) return series.map(() => null);
        return series.map((_, i) => {
          if (i < p - 1) return null;
          let s = 0;
          for (let k = i - p + 1; k <= i; k++) s += closes[k];
          return s / p;
        });
      };
      const sma20 = sma(20);
      const sma50 = sma(50);
      return {
        symbol: raw,
        range: cfg.range,
        interval: cfg.interval,
        series: series.map((d, i) => ({
          t: d.t,
          c: d.c,
          v: d.v,
          sma20: sma20[i],
          sma50: sma50[i],
        })),
        first: series[0]?.c ?? null,
        last: series.at(-1)?.c ?? null,
      };
    });
    res.json(data);
  } catch (err) {
    console.error('[chart]', err.message);
    res.status(502).json({ error: err.message });
  }
});

app.get('/api/macro', async (_req, res) => {
  try {
    const data = await cached('macro', CACHE_TTL_MS, buildMacro);
    res.json(data);
  } catch (err) {
    console.error('[macro]', err.message);
    res.status(502).json({ error: err.message });
  }
});

app.get('/api/market', async (_req, res) => {
  try {
    const data = await cached('market', 30_000, buildMarket);
    res.json(data);
  } catch (err) {
    console.error('[market]', err.message);
    res.status(502).json({ error: err.message });
  }
});

app.get('/api/news', async (req, res) => {
  const raw = String(req.query.symbol || '').trim().toUpperCase();
  if (!raw) return res.status(400).json({ error: 'symbol required' });
  try {
    const data = await cached(`news:${raw}`, CACHE_TTL_MS, () => buildNews(raw));
    res.json(data);
  } catch (err) {
    console.error('[news]', err.message);
    res.status(502).json({ error: err.message });
  }
});

// Orchestrator — quote + technicals + macro + news + earnings in parallel.
// DTE is accepted as a query param so macro & earnings radar can flag events
// that fall within the open contract.
app.get('/api/bundle', async (req, res) => {
  const raw = String(req.query.symbol || '').trim().toUpperCase();
  if (!raw) return res.status(400).json({ error: 'symbol required' });
  const dteParam = parseInt(req.query.dte, 10);
  const contractDTE = Number.isFinite(dteParam) && dteParam > 0 ? dteParam : null;

  const [quoteR, techR, macroR, newsR, earnR] = await Promise.allSettled([
    cached(`quote:${raw}`, CACHE_TTL_MS, () => buildQuote(raw)),
    cached(`tech:${raw}`, CACHE_TTL_MS, () => buildTechnicals(raw)),
    cached('macro', CACHE_TTL_MS, buildMacro),
    cached(`news:${raw}`, CACHE_TTL_MS, () => buildNews(raw)),
    cached(`earn:${raw}`, CACHE_TTL_MS, () => getEarningsRadar(raw, null)),
  ]);

  const pick = (r) => (r.status === 'fulfilled' ? r.value : null);
  const errOf = (r) => (r.status === 'rejected' ? r.reason.message : null);

  // Enrich macro with a DTE-aware calendar view (non-cached because DTE varies).
  const macro = pick(macroR);
  const macroCalendar = getMacroCalendar(contractDTE);

  // Re-flag earnings radar against requested DTE (peers already fetched).
  const earn = pick(earnR);
  let earningsRadar = earn;
  if (earn) {
    const flag = (d) =>
      d != null && contractDTE != null && d >= 0 && d <= contractDTE;
    earningsRadar = {
      ownEarnings: earn.ownEarnings
        ? { ...earn.ownEarnings, withinDTE: flag(earn.ownEarnings.daysUntil) }
        : null,
      peers: (earn.peers || []).map((p) => ({
        ...p,
        withinDTE: flag(p.daysUntil),
        note: flag(p.daysUntil)
          ? 'Earnings de peer DENTRO do período — pode causar movimento de setor.'
          : 'Fora do período da opção.',
      })),
    };
  }

  res.json({
    symbol: raw,
    timestamp: Date.now(),
    contractDTE,
    quote: pick(quoteR),
    technicals: pick(techR),
    macro: macro ? { ...macro, calendar: macroCalendar } : null,
    macroCalendar,
    news: pick(newsR),
    earningsRadar,
    errors: {
      quote: errOf(quoteR),
      technicals: errOf(techR),
      macro: errOf(macroR),
      news: errOf(newsR),
      earnings: errOf(earnR),
    },
  });
});

// AI proxy (SSE streaming).
// The API key is sanitised on every request in case .env was edited at runtime
// (Windows editors love sneaking in CRLFs or trailing whitespace), and accepts
// EITHER the canonical `{system, messages}` shape or a convenience `{prompt}`
// shape. Errors are emitted in the SSE stream so the front-end can surface
// them in the AI box instead of killing the request.
app.post('/api/ai', async (req, res) => {
  require('dotenv').config();
  const apiKey = (process.env.ANTHROPIC_API_KEY || '')
    .trim()
    .replace(/[\r\n\s\t]/g, '');
  console.log(
    '[AI] Key length:', apiKey.length,
    '| First 15:', apiKey.slice(0, 15),
    '| Valid prefix:', apiKey.startsWith('sk-ant-')
  );

  // Prepare SSE headers early so errors can be streamed.
  const writeSse = (obj) => {
    try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch (_) { /* noop */ }
  };
  const streamError = (msg) => {
    if (!res.headersSent) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();
    }
    writeSse({ type: 'content_block_delta', delta: { type: 'text_delta', text: msg } });
    writeSse({ type: 'message_stop' });
    res.end();
  };

  if (!apiKey || apiKey.length < 50 || !apiKey.startsWith('sk-ant-')) {
    console.error('[AI] key invalid/missing — refusing upstream call');
    return streamError(
      'ERRO: ANTHROPIC_API_KEY ausente ou inválida no .env. ' +
      'Confirme que começa com sk-ant- e tem ~108 caracteres.'
    );
  }

  const {
    prompt,
    system,
    messages: inboundMessages,
    model = process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-5',
    max_tokens = 1600,
    temperature = 0.2,
  } = req.body || {};

  // Accept either `messages[]` (canonical) or a single `prompt` string.
  let messages = inboundMessages;
  if (!Array.isArray(messages) || messages.length === 0) {
    if (typeof prompt === 'string' && prompt.trim()) {
      messages = [{ role: 'user', content: prompt }];
    } else {
      return streamError('ERRO: campo `messages[]` ou `prompt` é obrigatório.');
    }
  }

  try {
    const upstream = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model, max_tokens, temperature, system, messages, stream: true,
      }),
    });
    console.log('[AI] Anthropic response status:', upstream.status);
    if (!upstream.ok || !upstream.body) {
      const text = await upstream.text().catch(() => '');
      console.error('[ai] upstream non-200:', upstream.status, text.slice(0, 300));
      return streamError(
        `Erro Anthropic ${upstream.status}: ${(text || '').slice(0, 240) || 'sem corpo'}`
      );
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    req.on('close', () => {
      try { reader.cancel(); } catch (_) { /* noop */ }
    });
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      res.write(decoder.decode(value, { stream: true }));
    }
    console.log('[AI] Stream complete');
    res.end();
  } catch (err) {
    console.error('[ai]', err.message);
    streamError(`Erro de conexão: ${err.message}`);
  }
});

// Diagnostic endpoint to verify the API key is being read correctly.
app.get('/api/ai-test', (_req, res) => {
  require('dotenv').config();
  const key = (process.env.ANTHROPIC_API_KEY || '').trim().replace(/\s/g, '');
  res.json({
    keyPresent: !!key,
    keyLength: key.length,
    keyPrefix: key.slice(0, 15),
    valid: key.startsWith('sk-ant-') && key.length >= 50,
  });
});

app.get('/api/health', (_req, res) => res.json({ ok: true, time: Date.now() }));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Options terminal listening on http://0.0.0.0:${PORT}`);
});
