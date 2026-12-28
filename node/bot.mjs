// Northstar Favorites: a low-variance prediction-market bot for predicted.gg.
//
// Strategy, in one paragraph: prediction markets show a well-documented
// favorite-longshot bias, so this bot only buys the favorite side (YES
// contracts already priced between 0.72 and 0.93 on liquid Polymarket books),
// spreads the money over up to twelve unrelated contracts at about five
// percent of equity each, and then mostly sits still. A position is sold only
// when its price collapses below 0.50 (the thesis was wrong) or rises above
// 0.985 (almost nothing left to win). Under the race's MPPM(gamma = 10)
// scoring, variance is punished hard, so small diversified positions held
// quietly beat concentrated directional bets.
//
// The bot runs on the entrant's own machine during the race window and tags
// every order client_order_id = "mf1.<commit8>.<n>".
//
// Environment:
//   CT_API_KEY        predicted.gg agent key (required, never committed)
//   RACE_COMMIT8      first 8 hex chars of the submitted commit (required)
//   PREDICTED_API_URL API base, default https://api.predicted.gg
//   POLL_INTERVAL_SEC seconds between cycles, default 300
//   ONCE=1            run one cycle and exit

import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const PICKS = 12; // contracts held at once, at most
const TARGET_FRAC = 0.05; // equity fraction per contract
const MIN_MID = 0.72; // favorite band, lower edge
const MAX_MID = 0.93; // favorite band, upper edge
const MAX_SPREAD = 0.04; // only tight books
const STOP_MID = 0.5; // sell when the favorite stops being one
const TAKE_MID = 0.985; // sell when the remaining upside is dust
const DAY_MS = 86_400_000;
const MIN_DAYS_LEFT = 2; // skip contracts about to resolve
const MAX_DAYS_LEFT = 45; // and ones that will not move during the race
const MARKETS_READ = 600; // Polymarket markets scanned, most traded first
const SUFFIX = '_YES.POLYMARKET';

const baseUrl = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const apiKey = process.env.CT_API_KEY?.trim();
const commit8 = process.env.RACE_COMMIT8?.trim().toLowerCase();
if (!apiKey) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(commit8 ?? '')) throw new Error('RACE_COMMIT8 must be 8 hex chars');
const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC) || 300);
const runOnce = process.env.ONCE === '1';

// Starts at the clock so a restarted bot never reuses a client_order_id.
let seq = Math.floor(Date.now() / 1000);
const tokens = new Map(); // symbol -> Polymarket token id
let picks = [];
let nextPickAt = 0;

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

async function api(path, init = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function publicJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(20_000),
    headers: { accept: 'application/json', 'content-type': 'application/json' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

// predicted.gg names a Polymarket side from the market slug; rebuild that name
// so a listed instrument can be matched to the token Polymarket prices it by.
function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

async function findContracts(symbols) {
  const wanted = new Set(symbols);
  const found = new Map();
  const list = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));
  for (let offset = 0; offset < MARKETS_READ && found.size < wanted.size; offset += 100) {
    const markets = await publicJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
    );
    for (const m of markets) {
      const ids = list(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || ids.length !== 2) continue;
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const symbol = contractSymbol(m.slug, side, ids[i]);
        if (wanted.has(symbol)) {
          found.set(symbol, { symbol, token: ids[i], volume: Number(m.volume24hr) || 0, endsAt: Date.parse(m.endDate) });
        }
      }
    }
    if (markets.length < 100) break;
  }
  return found;
}

async function fetchBooks(tokenIds) {
  const books = new Map();
  if (tokenIds.length === 0) return books;
  const docs = await publicJson('https://clob.polymarket.com/books', {
    method: 'POST',
    body: JSON.stringify(tokenIds.map((t) => ({ token_id: t }))),
  });
  for (const doc of docs) {
    const bid = Math.max(...(doc.bids ?? []).map((l) => Number(l.price)));
    const ask = Math.min(...(doc.asks ?? []).map((l) => Number(l.price)));
    if (Number.isFinite(bid) && Number.isFinite(ask) && ask > bid) {
      books.set(doc.asset_id, { bid, ask, mid: (bid + ask) / 2 });
    }
  }
  return books;
}

async function listOpenSymbols() {
  const out = [];
  let cursor = '';
  do {
    const page = await api(
      `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    for (const i of page.items) {
      if (i.tradable && !i.close_only && i.symbol.endsWith(SUFFIX)) out.push(i.symbol);
    }
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  return out;
}

// Daily selection: the most traded favorites inside the price band.
async function refreshPicks() {
  const listed = await listOpenSymbols();
  const now = Date.now();
  const contracts = [...(await findContracts(listed)).values()]
    .filter((c) => c.endsAt > now + MIN_DAYS_LEFT * DAY_MS && c.endsAt < now + MAX_DAYS_LEFT * DAY_MS)
    .sort((a, b) => b.volume - a.volume)
    .slice(0, 120);
  const books = await fetchBooks(contracts.map((c) => c.token));
  const chosen = contracts
    .filter((c) => {
      const b = books.get(c.token);
      return b && b.mid >= MIN_MID && b.mid <= MAX_MID && b.ask - b.bid <= MAX_SPREAD;
    })
    .slice(0, PICKS);
  for (const c of chosen) tokens.set(c.symbol, c.token);
  if (chosen.length > 0) {
    picks = chosen.map((c) => c.symbol);
    nextPickAt = now + DAY_MS;
    const detail = chosen.map((c) => `${c.symbol}@${books.get(c.token).mid.toFixed(3)}`).join(', ');
    log(`picked ${picks.length} favorites: ${detail}`);
  } else {
    log('no contract inside the favorite band right now; retrying next cycle');
  }
}

async function placeOrder(request, why) {
  seq += 1;
  const clientOrderId = `mf1.${commit8}.${seq}`;
  try {
    const accepted = await api('/v1/orders', {
      method: 'POST',
      body: JSON.stringify({ client_order_id: clientOrderId, asset_class: 'prediction', time_in_force: 'gtc', ...request }),
    });
    log(`${request.side} ${request.symbol} (${why}) id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'}`);
    return true;
  } catch (err) {
    log(`${request.side} ${request.symbol} refused: ${err.message}`);
    return false;
  }
}

async function cycle() {
  const [account, posList] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map(
    (posList.items ?? []).map((p) => [String(p.symbol), { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') }]),
  );

  if (Date.now() >= nextPickAt) await refreshPicks();
  const held = [...positions].filter(([s, p]) => p.qty > 0 && s.endsWith(SUFFIX)).map(([s]) => s);
  const symbols = [...new Set([...held, ...picks])];
  if (symbols.length === 0) return;

  // Prices for anything held but not yet mapped to a Polymarket token.
  const unknown = symbols.filter((s) => !tokens.has(s));
  if (unknown.length > 0) {
    for (const [symbol, c] of await findContracts(unknown)) tokens.set(symbol, c.token);
  }
  const known = symbols.filter((s) => tokens.has(s));
  const books = await fetchBooks(known.map((s) => tokens.get(s)));

  for (const symbol of symbols) {
    const book = books.get(tokens.get(symbol));
    if (!book) continue;
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    const value = pos.qty * book.mid;
    const target = equity * TARGET_FRAC;

    if (pos.qty > 0 && (book.mid < STOP_MID || book.mid > TAKE_MID)) {
      await placeOrder(
        { symbol, side: 'sell', type: 'market', qty: pos.qtyText },
        book.mid < STOP_MID ? `stop, mid ${book.mid.toFixed(3)}` : `take, mid ${book.mid.toFixed(3)}`,
      );
      continue;
    }
    // Top up toward the target only while the contract is still a favorite,
    // and only when the gap is worth an order (half a percent of equity).
    if (picks.includes(symbol) && book.mid >= MIN_MID && book.mid <= MAX_MID && target - value > equity * 0.005) {
      await placeOrder(
        { symbol, side: 'buy', type: 'market', notional: (target - value).toFixed(2) },
        `favorite at ${book.mid.toFixed(3)}`,
      );
    }
  }
}

async function main() {
  log(`Northstar Favorites starting (commit8=${commit8}, poll=${pollSec}s, target=${TARGET_FRAC * 100}% x ${PICKS})`);
  for (;;) {
    try {
      await cycle();
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
