// scripts/update-free-tier.js
// CommonJS, zero npm dependencies — Ultra-Saver edition for OddsPapi v4 FREE tier (250 req/mo)
// Uses GET /v4/odds-by-tournaments (1 req per book for ALL upcoming games across up to 5 leagues),
// permanent local caches in data/, hard per-run credit cap, and 0-cost /v4/account + /v4/historical-odds.
const fs = require('node:fs/promises');
const path = require('node:path');

const ODDSPAPI_BASE = 'https://api.oddspapi.io/v4';
const API_KEY = (process.env.ODDSPAPI_API_KEY || '').trim();
const DATA_DIR = path.join(process.cwd(), 'data');

const OUTPUT_PATH = path.join(DATA_DIR, 'dashboard.json');
const MARKETS_CACHE_PATH = path.join(DATA_DIR, 'markets-cache.json');
const PARTICIPANTS_CACHE_PATH = path.join(DATA_DIR, 'participants-cache.json');
const KNOWN_FIXTURES_PATH = path.join(DATA_DIR, 'known-fixtures.json');
const HIST_ETAG_PATH = path.join(DATA_DIR, 'historical-etags.json');
const BOOK_ACCESS_CACHE_PATH = path.join(DATA_DIR, 'book-access-cache.json');
const SCORES_CACHE_PATH = path.join(DATA_DIR, 'scores-cache.json');
const GAME_LOGS_PATH = path.join(DATA_DIR, 'game-logs.json');

const MARKETS_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days (saves 1 req on almost every run)
const BLOCKED_BOOK_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days (never retry 403 books every run)
const MAX_OUTPUT_GAMES = 40;
const MAX_MARKETS_PER_GAME = 24;
const MAX_KNOWN_PER_LEAGUE = 30;
const SETTLED_BUFFER_MS = 5 * 60 * 60 * 1000; // 5h post-start before probing free /v4/historical-odds

// Mode & credit controls
const RAW_MODE = String(process.env.UPDATE_MODE || 'ultra_saver').trim().toLowerCase();
const UPDATE_MODE = ['ultra_saver', 'history_only', 'full_board'].includes(RAW_MODE) ? RAW_MODE : 'ultra_saver';
const MAX_BOOKS = Math.max(1, Math.min(5, Number(process.env.MAX_BOOKS || 1) || 1));
const REQUESTED_BOOKS = String(process.env.ODDSPAPI_BOOKS || 'auto')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter((s) => s && s !== 'auto');
const MAX_CREDITS_PER_RUN = UPDATE_MODE === 'history_only'
  ? 0
  : Math.max(0, Number(process.env.MAX_CREDITS_PER_RUN ?? 5));

const MAX_UPCOMING_FULL_BOARD = Math.max(0, Number(process.env.MAX_UPCOMING_GAMES || 3));
const MAX_SETTLED_PER_LEAGUE = Math.max(0, Number(process.env.MAX_SETTLED_HISTORY || 3));
const INCLUDE_SCORES = String(process.env.INCLUDE_SCORES || 'false').toLowerCase() === 'true';
const SEED_HISTORY = String(process.env.SEED_HISTORY || 'false').toLowerCase() === 'true';
const FORCE_REFRESH_MARKETS = String(process.env.REFRESH_MARKETS || 'false').toLowerCase() === 'true';

// Verified OddsPapi v4 league IDs (sportId, tournamentId, moneyline marketId)
const LEAGUE_CONFIG = {
  NBA: { sportId: 11, tournamentId: 132, mlMarketId: 111 },
  NFL: { sportId: 14, tournamentId: 31, mlMarketId: 141 },
  MLB: { sportId: 13, tournamentId: 109, mlMarketId: 131 },
  NHL: { sportId: 15, tournamentId: 234, mlMarketId: 151 },
};

const TOURNAMENT_TO_LEAGUE = Object.fromEntries(
  Object.entries(LEAGUE_CONFIG).map(([k, v]) => [String(v.tournamentId), k])
);

const SELECTED_LEAGUES = (process.env.ODDSPAPI_LEAGUES || 'NBA,NFL,MLB')
  .split(',')
  .map((s) => s.trim().toUpperCase())
  .filter((k) => Boolean(LEAGUE_CONFIG[k]));

const SHARP_BOOK_PRIORITY = ['pinnacle', 'pinnacle+30', 'singbet', 'sbobet', 'betcris'];
const SOFT_BOOK_PRIORITY = ['fanduel', 'draftkings', 'betmgm', 'caesars', 'betrivers', 'bet365', '1xbet', 'williamhill'];
const PREFERRED_HIST_BOOKS = ['pinnacle', 'pinnacle+30', 'fanduel', 'draftkings', 'bet365', 'caesars', 'betmgm', 'singbet', 'sbobet', '1xbet'];
const EXCHANGE_SLUGS = new Set(['polymarket', 'kalshi', 'betfair-ex', 'smarkets', 'betdaq', 'matchbook', 'orbitx', 'novig', 'prophet-x']);

// Free endpoints never increment monthly request quota
const FREE_ENDPOINTS = new Set(['/account', '/historical-odds']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sanitize(text) {
  const s = String(text ?? '');
  return API_KEY ? s.split(API_KEY).join('[REDACTED]') : s;
}

async function readJson(filePath, fallback) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJson(filePath, obj) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(obj, null, 2));
}

// Per-endpoint sequential rate-limit tracker (in ms)
const lastCallByEndpoint = {};
const MIN_WAIT_MS = {
  '/account': 650,
  '/markets': 1200,
  '/fixtures': 650,
  '/odds': 650,
  '/odds-by-tournaments': 750,
  '/scores': 1100,
  '/historical-odds': 3600, // Docs require >= 3s (304 responses also count)
};

// Runtime credit accounting
let creditsUsedThisRun = 0;
let billableBreakdown = {};
let cacheHits = [];

function canSpend(cost = 1) {
  return creditsUsedThisRun + cost <= MAX_CREDITS_PER_RUN;
}

function recordSpend(endpoint) {
  if (FREE_ENDPOINTS.has(endpoint)) return;
  creditsUsedThisRun += 1;
  billableBreakdown[endpoint] = (billableBreakdown[endpoint] || 0) + 1;
}

async function apiGet(endpoint, params = {}, extraHeaders = {}, retries = 2) {
  const isFree = FREE_ENDPOINTS.has(endpoint);
  if (!isFree && !canSpend(1)) {
    const err = new Error(`Run credit cap reached (${MAX_CREDITS_PER_RUN})`);
    err.code = 'RUN_CAP_REACHED';
    throw err;
  }

  const minWait = MIN_WAIT_MS[endpoint] || 1000;
  const elapsed = Date.now() - (lastCallByEndpoint[endpoint] || 0);
  if (elapsed < minWait) {
    await sleep(minWait - elapsed);
  }

  const url = new URL(`${ODDSPAPI_BASE}${endpoint}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  url.searchParams.set('apiKey', API_KEY);

  lastCallByEndpoint[endpoint] = Date.now();
  const res = await fetch(url.toString(), { headers: extraHeaders });

  if (res.status === 304) {
    return { notModified: true, etag: res.headers.get('etag') || extraHeaders['If-None-Match'] || null, data: null };
  }

  const rawText = await res.text();
  let json = null;
  try {
    json = JSON.parse(rawText);
  } catch {
    json = { raw: sanitize(rawText.slice(0, 240)) };
  }

  if (res.status === 429) {
    const code = json?.error?.code || '';
    if (code === 'REQUEST_LIMIT_EXCEEDED') {
      const err = new Error('REQUEST_LIMIT_EXCEEDED');
      err.code = 'REQUEST_LIMIT_EXCEEDED';
      throw err;
    }
    if (retries > 0) {
      const waitMs = Math.min(10000, Number(json?.error?.retryMs || 2500) + 350);
      console.log(`Rate limited on ${endpoint}; waiting ${waitMs}ms...`);
      await sleep(waitMs);
      return apiGet(endpoint, params, extraHeaders, retries - 1);
    }
  }

  if (!res.ok) {
    // Only count billable calls that aren't auth/access rejections; conservative accounting if unsure
    if (!isFree && res.status !== 401 && res.status !== 403 && res.status !== 429) {
      recordSpend(endpoint);
    }
    const err = new Error(`${endpoint} HTTP ${res.status}: ${sanitize(json?.error?.code || json?.error?.message || rawText.slice(0, 180))}`);
    err.status = res.status;
    err.code = json?.error?.code || null;
    throw err;
  }

  recordSpend(endpoint);
  return { notModified: false, etag: res.headers.get('etag') || null, data: json };
}

function summarizeAccount(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const subs = Array.isArray(raw.subscriptions) ? raw.subscriptions : [];
  const active = subs.filter((s) => s && s.is_active);
  const chosen = active.length ? active : subs;

  const bookMap = new Map();
  const sportIds = new Set();
  let requestLimit = null;
  let requestCount = null;

  for (const sub of chosen) {
    if (typeof sub.request_limit === 'number') requestLimit = (requestLimit ?? 0) + sub.request_limit;
    if (typeof sub.request_count === 'number') requestCount = (requestCount ?? 0) + sub.request_count;
    if (Array.isArray(sub.sport_ids)) sub.sport_ids.forEach((id) => sportIds.add(id));

    if (sub.bookmakers && typeof sub.bookmakers === 'object') {
      for (const [slug, flags] of Object.entries(sub.bookmakers)) {
        const prev = bookMap.get(slug) || { slug, hasLiveOdds: false, hasPlayerProps: false };
        if (flags?.has_live_odds) prev.hasLiveOdds = true;
        if (flags?.has_player_props) prev.hasPlayerProps = true;
        bookMap.set(slug, prev);
      }
    }
  }

  const bookmakers = [...bookMap.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  return {
    isActive: active.length > 0,
    requestCount,
    requestLimit,
    sportIds: [...sportIds].sort((a, b) => a - b),
    liveOddsBookCount: bookmakers.filter((b) => b.hasLiveOdds).length,
    playerPropBookCount: bookmakers.filter((b) => b.hasPlayerProps).length,
    bookmakers,
  };
}

function buildFallbackMarkets() {
  return {
    '111': { marketId: 111, marketName: 'Moneyline', playerProp: false, sportId: 11, handicap: 0, period: 'fulltime', marketType: '1x2', marketLength: 2, outcomes: [{ outcomeId: 111, outcomeName: '1' }, { outcomeId: 112, outcomeName: '2' }] },
    '131': { marketId: 131, marketName: 'Moneyline', playerProp: false, sportId: 13, handicap: 0, period: 'fulltime', marketType: '1x2', marketLength: 2, outcomes: [{ outcomeId: 131, outcomeName: '1' }, { outcomeId: 132, outcomeName: '2' }] },
    '141': { marketId: 141, marketName: 'Moneyline', playerProp: false, sportId: 14, handicap: 0, period: 'fulltime', marketType: '1x2', marketLength: 2, outcomes: [{ outcomeId: 141, outcomeName: '1' }, { outcomeId: 142, outcomeName: '2' }] },
    '151': { marketId: 151, marketName: 'Moneyline', playerProp: false, sportId: 15, handicap: 0, period: 'fulltime', marketType: '1x2', marketLength: 2, outcomes: [{ outcomeId: 151, outcomeName: '1' }, { outcomeId: 152, outcomeName: '2' }] },
  };
}

function buildMarketCatalog(rawMarkets) {
  const list = Array.isArray(rawMarkets) ? rawMarkets : rawMarkets?.data || [];
  const map = {};
  for (const m of list) {
    map[String(m.marketId)] = {
      marketId: m.marketId,
      marketName: m.marketName || `Market ${m.marketId}`,
      playerProp: Boolean(m.playerProp),
      sportId: m.sportId ?? null,
      handicap: Number.isFinite(Number(m.handicap)) ? Number(m.handicap) : 0,
      period: m.period || 'fulltime',
      marketType: m.marketType || '',
      marketLength: m.marketLength ?? (m.outcomes?.length || 0),
      outcomes: (m.outcomes || []).map((o) => ({
        outcomeId: o.outcomeId,
        outcomeName: o.outcomeName || String(o.outcomeId),
      })),
    };
  }
  return map;
}

async function getMarketCatalog(warnings, quotaExhausted) {
  const cached = await readJson(MARKETS_CACHE_PATH, null);
  const age = cached?.fetchedAt ? Date.now() - new Date(cached.fetchedAt).getTime() : Infinity;
  if (!FORCE_REFRESH_MARKETS && cached?.markets && Object.keys(cached.markets).length > 0 && age < MARKETS_TTL_MS) {
    cacheHits.push('markets');
    console.log(`Cache hit: markets (${Object.keys(cached.markets).length} markets, 0 req)`);
    return cached.markets;
  }

  if (quotaExhausted || UPDATE_MODE === 'history_only' || !canSpend(1)) {
    if (cached?.markets) {
      cacheHits.push('markets');
      return cached.markets;
    }
    return buildFallbackMarkets();
  }

  try {
    const resp = await apiGet('/markets', { language: 'en' });
    const markets = buildMarketCatalog(resp.data);
    await writeJson(MARKETS_CACHE_PATH, { fetchedAt: new Date().toISOString(), markets });
    console.log(`Fetched & cached ${Object.keys(markets).length} markets (1 req, valid 90 days)`);
    return markets;
  } catch (err) {
    if (cached?.markets) {
      warnings.push(`Using cached markets (${sanitize(err.message)})`);
      return cached.markets;
    }
    warnings.push(`Using built-in core market fallback (${sanitize(err.message)})`);
    return buildFallbackMarkets();
  }
}

function isBookBlocked(slug, bookAccessCache) {
  const entry = bookAccessCache[slug];
  if (!entry || !entry.blockedAt) return false;
  return Date.now() - new Date(entry.blockedAt).getTime() < BLOCKED_BOOK_TTL_MS;
}

function chooseCandidateBooks(accountSummary, bookAccessCache) {
  const enabled = (accountSummary?.bookmakers || []).map((b) => b.slug);
  const enabledSet = new Set(enabled);
  const pool = [];
  const push = (slug) => {
    if (!slug || pool.includes(slug) || isBookBlocked(slug, bookAccessCache)) return;
    pool.push(slug);
  };

  if (REQUESTED_BOOKS.length > 0) {
    REQUESTED_BOOKS.forEach((s) => {
      if (!enabledSet.size || enabledSet.has(s)) push(s);
    });
    if (pool.length) return pool;
  }

  // Default smart auto-pick: sharp reference first, then US/global soft books, then anything else enabled
  const sharp = SHARP_BOOK_PRIORITY.filter((s) => (!enabledSet.size || enabledSet.has(s)) && !EXCHANGE_SLUGS.has(s));
  const soft = SOFT_BOOK_PRIORITY.filter((s) => (!enabledSet.size || enabledSet.has(s)) && !EXCHANGE_SLUGS.has(s));
  const rest = enabled.filter((s) => !EXCHANGE_SLUGS.has(s));

  if (sharp.length) push(sharp[0]); // 1st slot: Pinnacle (or sharpest available)
  soft.forEach(push);               // 2nd+ slots: top soft books for +EV / Arb
  sharp.slice(1).forEach(push);
  rest.forEach(push);
  enabled.filter((s) => EXCHANGE_SLUGS.has(s)).forEach(push);

  return pool.length ? pool : ['pinnacle', 'fanduel', 'draftkings'];
}

function normalizeTournamentOddsResponse(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw.data)) return raw.data;
  if (Array.isArray(raw.fixtures)) return raw.fixtures;
  if (typeof raw === 'object') {
    const out = [];
    for (const [key, val] of Object.entries(raw)) {
      if (val && typeof val === 'object' && (val.fixtureId || val.bookmakerOdds || val.participant1Id != null)) {
        out.push({ fixtureId: val.fixtureId || key, ...val });
      }
    }
    return out;
  }
  return [];
}

function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function harvestParticipantsAndFixtures(fixturesList, participantsCache, knownFixtures) {
  let addedNames = 0;
  let addedFixtures = 0;

  for (const fx of fixturesList) {
    if (!fx || !fx.fixtureId) continue;
    const tid = fx.tournamentId != null ? String(fx.tournamentId) : null;
    const leagueKey = tid && TOURNAMENT_TO_LEAGUE[tid] ? TOURNAMENT_TO_LEAGUE[tid] : null;

    if (fx.participant1Id != null && fx.participant1Name) {
      const id = String(fx.participant1Id);
      if (!participantsCache[id]) addedNames += 1;
      participantsCache[id] = {
        name: fx.participant1Name,
        shortName: fx.participant1ShortName || null,
        abbr: fx.participant1Abbr || null,
      };
    }
    if (fx.participant2Id != null && fx.participant2Name) {
      const id = String(fx.participant2Id);
      if (!participantsCache[id]) addedNames += 1;
      participantsCache[id] = {
        name: fx.participant2Name,
        shortName: fx.participant2ShortName || null,
        abbr: fx.participant2Abbr || null,
      };
    }

    const prev = knownFixtures[fx.fixtureId] || {};
    if (!knownFixtures[fx.fixtureId]) addedFixtures += 1;
    knownFixtures[fx.fixtureId] = {
      fixtureId: fx.fixtureId,
      sport: leagueKey || prev.sport || null,
      sportId: fx.sportId ?? prev.sportId ?? null,
      tournamentId: fx.tournamentId ?? prev.tournamentId ?? null,
      participant1Id: fx.participant1Id ?? prev.participant1Id ?? null,
      participant2Id: fx.participant2Id ?? prev.participant2Id ?? null,
      participant1Name: fx.participant1Name || prev.participant1Name || null,
      participant2Name: fx.participant2Name || prev.participant2Name || null,
      participant1Abbr: fx.participant1Abbr || prev.participant1Abbr || null,
      participant2Abbr: fx.participant2Abbr || prev.participant2Abbr || null,
      startTime: fx.startTime || prev.startTime || null,
      statusId: fx.statusId ?? prev.statusId ?? 0,
      statusName: fx.statusName || prev.statusName || null,
      seenAt: new Date().toISOString(),
    };
  }

  return { addedNames, addedFixtures };
}

function pruneKnownFixtures(knownFixtures) {
  const byLeague = {};
  for (const fx of Object.values(knownFixtures)) {
    const k = fx.sport || 'OTHER';
    if (!byLeague[k]) byLeague[k] = [];
    byLeague[k].push(fx);
  }
  const kept = {};
  const now = Date.now();
  for (const list of Object.values(byLeague)) {
    // Keep upcoming games + most recent finished games (cap per league to prevent repo bloat)
    const upcoming = list
      .filter((f) => f.startTime && new Date(f.startTime).getTime() >= now - 12 * 60 * 60 * 1000)
      .sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime())
      .slice(0, MAX_KNOWN_PER_LEAGUE);
    const past = list
      .filter((f) => f.startTime && new Date(f.startTime).getTime() < now - 12 * 60 * 60 * 1000)
      .sort((a, b) => new Date(b.startTime).getTime() - new Date(a.startTime).getTime())
      .slice(0, 15);
    for (const f of [...upcoming, ...past]) kept[f.fixtureId] = f;
  }
  return kept;
}

function resolveTeamMeta(fx, participantsCache) {
  const p1 = fx.participant1Id != null ? participantsCache[String(fx.participant1Id)] : null;
  const p2 = fx.participant2Id != null ? participantsCache[String(fx.participant2Id)] : null;
  const home = fx.participant1Name || p1?.name || (fx.participant1Id != null ? `Team #${fx.participant1Id}` : 'Home');
  const away = fx.participant2Name || p2?.name || (fx.participant2Id != null ? `Team #${fx.participant2Id}` : 'Away');
  return {
    homeName: home,
    awayName: away,
    homeAbbr: fx.participant1Abbr || p1?.abbr || home,
    awayAbbr: fx.participant2Abbr || p2?.abbr || away,
  };
}

function classifyGameMarket(meta, leagueCfg) {
  if (!meta || meta.playerProp) return null;

  const mid = Number(meta.marketId);
  const mType = String(meta.marketType || '').toLowerCase();
  const mName = String(meta.marketName || '').toLowerCase();
  const period = String(meta.period || '').toLowerCase();
  const len = (meta.outcomes || []).length;

  // Always allow the verified 2-way full-game moneyline ID (sportId * 10 + 1)
  if (mid === leagueCfg.mlMarketId) {
    return { category: 'moneyline', scope: 'ot', isThreeWay: false };
  }

  if (len < 2 || len > 3) return null;

  // Keep only full-game / final-result scopes (reject quarters, halves, periods, innings)
  if (period && !['result', 'fulltime', 'fulltime+overtime', 'match'].includes(period)) {
    return null;
  }

  // Exclude team totals, props, corners, cards, European 3-way handicaps, odd/even, etc.
  if (/teamtotal|team\s*total|team[12]|corner|booking|card|shot|save|penalt|own[\s-]?goal|substit|spreads-european/.test(mType)) {
    return null;
  }
  const combined = `${mType} ${mName}`;
  if (/(^|\s)(1st|2nd|3rd|4th|first|second|third|fourth|half|quarter|period|inning|set\s+\d|team\s*total|odd\/?even|odd-even|margin|exact\s*score|double\s*chance|both\s*teams|draw\s*no\s*bet|european|corner|booking|card|player|home\s+total|away\s+total)/.test(combined)) {
    return null;
  }

  const scope = (period === 'result' || period === 'fulltime+overtime' || /incl\.?\s*(ot|overtime)|penalties/.test(mName))
    ? 'ot'
    : 'reg';

  if (mType === '1x2' || /moneyline|winner|full time result/.test(combined)) {
    return { category: 'moneyline', scope, isThreeWay: len === 3 };
  }
  if (len === 2 && (mType === 'spreads' || /\bspread|\bhandicap|\bah\b/.test(combined))) {
    return { category: 'spread', scope, isThreeWay: false };
  }
  if (len === 2 && (mType === 'totals' || /\btotal|over[\s/-]*under|\bo\/u\b/.test(combined))) {
    return { category: 'total', scope, isThreeWay: false };
  }
  return null;
}

function formatLineNum(num) {
  const n = Number(num);
  if (!Number.isFinite(n)) return '';
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2)));
}

function formatSignedNum(num) {
  const n = Number(num);
  if (!Number.isFinite(n)) return '';
  const body = formatLineNum(n);
  return n > 0 ? `+${body}` : body;
}

function formatPrettyOutcome(rawName, category, handicap, team) {
  const name = String(rawName || '').trim();
  const lower = name.toLowerCase();
  const h = Number(handicap);
  const hasLineInName = /[-+]?\d+(\.\d+)?/.test(name.replace(/^[12](?=\s|$|\()/, ''));

  let side = 'other';
  if (category === 'total') {
    if (lower.includes('over')) {
      side = 'over';
      return {
        label: !hasLineInName && Number.isFinite(h) && h > 0 ? `Over ${formatLineNum(h)}` : name,
        side,
      };
    }
    if (lower.includes('under')) {
      side = 'under';
      return {
        label: !hasLineInName && Number.isFinite(h) && h > 0 ? `Under ${formatLineNum(h)}` : name,
        side,
      };
    }
    return { label: name, side };
  }

  const isHomeToken = lower === '1' || lower === 'home' || /^1(\s|\(|$)/.test(lower) || lower.startsWith('home ');
  const isAwayToken = lower === '2' || lower === 'away' || /^2(\s|\(|$)/.test(lower) || lower.startsWith('away ');

  if (category === 'moneyline') {
    if (isHomeToken) return { label: team.homeName, side: 'home' };
    if (isAwayToken) return { label: team.awayName, side: 'away' };
    if (lower === 'x' || lower === 'draw') return { label: 'Draw', side: 'draw' };
    return { label: name, side };
  }

  if (category === 'spread') {
    if (isHomeToken) {
      side = 'home';
      const cleaned = name.replace(/^(1|home)\s*/i, '').trim();
      const suffix = !hasLineInName && Number.isFinite(h)
        ? ` ${h === 0 ? 'PK' : formatSignedNum(h)}`
        : (cleaned ? ` ${cleaned}` : '');
      return { label: `${team.homeName}${suffix}`, side };
    }
    if (isAwayToken) {
      side = 'away';
      const cleaned = name.replace(/^(2|away)\s*/i, '').trim();
      const suffix = !hasLineInName && Number.isFinite(h)
        ? ` ${h === 0 ? 'PK' : formatSignedNum(-h)}`
        : (cleaned ? ` ${cleaned}` : '');
      return { label: `${team.awayName}${suffix}`, side };
    }
    return { label: name, side };
  }

  return { label: name, side };
}

function marketBalanceScore(m) {
  let best = Infinity;
  for (const bk of Object.values(m.books || {})) {
    if (bk.suspended || bk.bookmakerIsActive === false) continue;
    const vals = Object.values(bk.prices || {})
      .map((p) => Number(p?.price))
      .filter((p) => Number.isFinite(p) && p > 1);
    if (vals.length === 2) {
      const q1 = 1 / vals[0];
      const q2 = 1 / vals[1];
      const sum = q1 + q2;
      const dist = Math.abs((q1 / sum) - 0.5);
      if (dist < best) best = dist;
    }
  }
  return best;
}

function pickCategoryMarkets(list, maxAlt) {
  if (!list.length) return [];

  // Prefer incl.-OT ('ot') over regulation ('reg') and 2-way over 3-way
  const hasOT2Way = list.some((m) => m.scope === 'ot' && !m.isThreeWay);
  let pool = hasOT2Way
    ? list.filter((m) => m.scope === 'ot' && !m.isThreeWay)
    : list;

  // Primary line: explicit mainLine === true first, then most books, then closest to 50/50
  pool.sort((a, b) => {
    if (a.hasExplicitMain !== b.hasExplicitMain) return b.hasExplicitMain ? 1 : -1;
    const bc = Object.keys(b.books).length - Object.keys(a.books).length;
    if (bc !== 0) return bc;
    return marketBalanceScore(a) - marketBalanceScore(b);
  });

  const primary = pool[0];
  primary.isPrimaryLine = true;
  const center = Number(primary.handicap) || 0;

  if (maxAlt <= 0 || pool.length === 1) return [primary];

  const alts = pool
    .slice(1)
    .sort((a, b) => Math.abs((Number(a.handicap) || 0) - center) - Math.abs((Number(b.handicap) || 0) - center))
    .slice(0, maxAlt)
    .sort((a, b) => (Number(a.handicap) || 0) - (Number(b.handicap) || 0));

  return [primary, ...alts];
}

function parseFixtureOdds(fxMeta, oddsData, leagueKey, leagueCfg, marketCatalog, participantsCache) {
  const team = resolveTeamMeta(fxMeta, participantsCache);
  const bookmakerOdds = oddsData?.bookmakerOdds || {};
  const marketsById = {};
  const props = [];

  for (const [bookSlug, bkData] of Object.entries(bookmakerOdds)) {
    const bkMarkets = bkData?.markets || {};
    for (const [marketId, marketObj] of Object.entries(bkMarkets)) {
      if (marketObj?.marketActive === false) continue;
      const meta = marketCatalog[String(marketId)] || {
        marketId: Number(marketId),
        marketName: Number(marketId) === leagueCfg.mlMarketId ? 'Moneyline' : `Market ${marketId}`,
        playerProp: false,
        handicap: 0,
        period: Number(marketId) === leagueCfg.mlMarketId ? 'result' : 'fulltime',
        marketType: Number(marketId) === leagueCfg.mlMarketId ? '1x2' : '',
        outcomes: Object.keys(marketObj?.outcomes || {}).map((oid) => ({ outcomeId: oid, outcomeName: oid })),
      };

      const cls = classifyGameMarket(meta, leagueCfg);
      const outcomesObj = marketObj?.outcomes || {};
      const gamePrices = {};
      let hasGameMain = false;
      let marketExplicitMain = false;

      for (const [outcomeId, oObj] of Object.entries(outcomesObj)) {
        const players = oObj?.players || {};
        for (const [playerId, pData] of Object.entries(players)) {
          if (!pData || pData.active === false) continue;
          const price = Number(pData.price);
          if (!Number.isFinite(price) || price <= 1) continue;

          if (playerId === '0') {
            if (cls) {
              const isMain = pData.mainLine === true;
              if (isMain) marketExplicitMain = true;
              gamePrices[String(outcomeId)] = {
                price,
                priceAmerican: pData.priceAmerican || null,
                priceFractional: pData.priceFractional || null,
                limit: pData.limit ?? null,
                mainLine: isMain,
                changedAt: pData.changedAt || null,
                bookmakerChangedAt: pData.bookmakerChangedAt || null,
              };
              hasGameMain = true;
            }
          } else if (pData.playerName) {
            const outcomeMeta = (meta.outcomes || []).find((o) => String(o.outcomeId) === String(outcomeId));
            const outcomeLabel = outcomeMeta?.outcomeName || String(outcomeId);
            const lower = outcomeLabel.toLowerCase();
            const side = lower.includes('under') ? 'under' : (lower.includes('over') || /\d+\+/.test(lower)) ? 'over' : 'other';
            const line = meta.handicap !== 0 ? meta.handicap : null;

            props.push({
              sport: leagueKey,
              fixtureId: fxMeta.fixtureId,
              matchup: `${team.awayName} @ ${team.homeName}`,
              bookmaker: bookSlug,
              marketId: String(marketId),
              marketLabel: meta.marketName,
              outcomeLabel,
              playerId: String(playerId),
              playerName: pData.playerName,
              side,
              line,
              price,
              priceAmerican: pData.priceAmerican || null,
              priceFractional: pData.priceFractional || null,
              opponentID: fxMeta.participant2Id != null ? String(fxMeta.participant2Id) : null,
            });
          }
        }
      }

      if (hasGameMain && cls) {
        if (!marketsById[String(marketId)]) {
          const prettyOutcomes = (meta.outcomes || []).map((o) => {
            const fmt = formatPrettyOutcome(o.outcomeName, cls.category, meta.handicap, team);
            return {
              outcomeId: o.outcomeId,
              outcomeName: fmt.label,
              side: fmt.side,
            };
          });
          marketsById[String(marketId)] = {
            marketId: String(marketId),
            marketName: meta.marketName,
            marketType: meta.marketType,
            category: cls.category,
            scope: cls.scope,
            isThreeWay: cls.isThreeWay,
            period: meta.period,
            handicap: meta.handicap,
            outcomes: prettyOutcomes,
            hasExplicitMain: marketExplicitMain,
            isPrimaryLine: false,
            books: {},
          };
        } else if (marketExplicitMain) {
          marketsById[String(marketId)].hasExplicitMain = true;
        }
        marketsById[String(marketId)].books[bookSlug] = {
          bookmakerIsActive: bkData.bookmakerIsActive !== false,
          suspended: Boolean(bkData.suspended),
          fixturePath: bkData.fixturePath || null,
          prices: gamePrices,
        };
      }
    }
  }

  const all = Object.values(marketsById);
  const ml = pickCategoryMarkets(all.filter((m) => m.category === 'moneyline'), 0);
  const totals = pickCategoryMarkets(all.filter((m) => m.category === 'total'), 8);
  const spreads = pickCategoryMarkets(all.filter((m) => m.category === 'spread'), 8);

  const rankedMarkets = [...ml, ...totals, ...spreads]
    .slice(0, MAX_MARKETS_PER_GAME)
    .map(({ hasExplicitMain, ...rest }) => rest);

  return {
    game: {
      sport: leagueKey,
      fixtureId: fxMeta.fixtureId,
      matchup: `${team.awayName} @ ${team.homeName}`,
      homeTeam: team.homeName,
      awayTeam: team.awayName,
      startTime: fxMeta.startTime || null,
      statusId: fxMeta.statusId ?? 0,
      statusName: fxMeta.statusName || 'Pre-Game',
      markets: rankedMarkets,
    },
    props,
  };
}
function calculateHitRates(gameLogs, line, side, opponentID) {
  const empty = { hits: 0, total: 0, pct: null };
  if (typeof line !== 'number' || Number.isNaN(line) || side === 'other') {
    return { L5: empty, L10: empty, L15: empty, H2H: empty, season: empty };
  }
  const valid = (gameLogs || []).filter((g) => typeof g.value === 'number' && !Number.isNaN(g.value));
  const grade = (games) => {
    const decided = games.filter((g) => g.value !== line);
    if (!decided.length) return empty;
    const hits = decided.filter((g) => (side === 'over' ? g.value > line : g.value < line)).length;
    return { hits, total: decided.length, pct: Math.round((hits / decided.length) * 100) };
  };
  const h2h = opponentID ? valid.filter((g) => String(g.opponentID) === String(opponentID)) : [];
  return {
    L5: grade(valid.slice(0, 5)),
    L10: grade(valid.slice(0, 10)),
    L15: grade(valid.slice(0, 15)),
    H2H: grade(h2h),
    season: grade(valid),
  };
}

function pickHistoricalBooks(accountSummary) {
  const enabled = (accountSummary?.bookmakers || [])
    .map((b) => b.slug)
    .filter((slug) => !EXCHANGE_SLUGS.has(slug));
  if (!enabled.length) return ['pinnacle', 'fanduel', 'draftkings'];

  const picked = [];
  for (const pref of PREFERRED_HIST_BOOKS) {
    if (enabled.includes(pref) && !picked.includes(pref)) picked.push(pref);
    if (picked.length === 3) break;
  }
  for (const slug of enabled) {
    if (picked.length >= 3) break;
    if (!picked.includes(slug)) picked.push(slug);
  }
  return picked;
}

function formatScoreSummary(scorePayload, team) {
  if (!scorePayload || typeof scorePayload !== 'object') return null;
  const p1 = team.homeAbbr || team.homeName || 'Home';
  const p2 = team.awayAbbr || team.awayName || 'Away';
  const s = scorePayload.scores || scorePayload;
  if (s.participant1 != null && s.participant2 != null) {
    return `${p2} ${s.participant2} – ${p1} ${s.participant1}`;
  }
  if (s.homeScore != null && s.awayScore != null) {
    return `${p2} ${s.awayScore} – ${p1} ${s.homeScore}`;
  }
  if (Array.isArray(s.periods) && s.periods.length) {
    const last = s.periods[s.periods.length - 1];
    const h = last?.participant1 ?? last?.home ?? last?.score1;
    const a = last?.participant2 ?? last?.away ?? last?.score2;
    if (h != null && a != null) return `${p2} ${a} – ${p1} ${h} (${last.period || 'Final'})`;
  }
  return null;
}

function downsampleTicks(ticks, maxPts = 120) {
  if (ticks.length <= maxPts) return ticks;
  const out = [ticks[0]];
  const stride = (ticks.length - 2) / (maxPts - 2);
  for (let i = 1; i < maxPts - 1; i++) out.push(ticks[Math.round(i * stride)]);
  out.push(ticks[ticks.length - 1]);
  return out;
}

async function fetchHistoricalOutcomeSeries(fixtureId, outcomeId, books, etagStore) {
  const cacheKey = `${fixtureId}|${outcomeId}|${books.join(',')}`;
  const headers = {};
  if (etagStore[cacheKey]) headers['If-None-Match'] = etagStore[cacheKey];

  try {
    const resp = await apiGet('/historical-odds', { fixtureId, bookmakers: books.join(','), outcomeId }, headers);
    if (resp.etag) etagStore[cacheKey] = resp.etag;
    if (resp.notModified) return { notModified: true, series: null };

    const series = {};
    const bookmakersObj = resp.data?.bookmakers || {};
    for (const [bkSlug, bkData] of Object.entries(bookmakersObj)) {
      const markets = bkData?.markets || {};
      const collected = [];
      for (const mObj of Object.values(markets)) {
        const oObj = mObj?.outcomes?.[String(outcomeId)];
        const arr = oObj?.players?.['0'];
        if (Array.isArray(arr)) {
          for (const row of arr) {
            if (row && row.active !== false && Number(row.price) > 1 && row.createdAt) {
              collected.push({ t: row.createdAt, price: Number(row.price), limit: row.limit ?? null });
            }
          }
        }
      }
      if (collected.length) {
        collected.sort((a, b) => new Date(a.t).getTime() - new Date(b.t).getTime());
        series[bkSlug] = downsampleTicks(collected, 120);
      }
    }
    return { notModified: false, series };
  } catch (err) {
    if (books.length > 1 && err.status !== 404 && err.status !== 403 && err.code !== 'REQUEST_LIMIT_EXCEEDED') {
      const merged = {};
      for (const single of books) {
        try {
          const singleRes = await fetchHistoricalOutcomeSeries(fixtureId, outcomeId, [single], etagStore);
          Object.assign(merged, singleRes.series || {});
        } catch {
          // skip unavailable book
        }
      }
      return { notModified: false, series: merged };
    }
    throw err;
  }
}

async function fetchLeagueFixturesAll(leagueCfg, statusId = null) {
  const params = { tournamentId: leagueCfg.tournamentId };
  if (statusId != null) {
    params.statusId = statusId;
    params.hasOdds = 'true';
  }
  const resp = await apiGet('/fixtures', params);
  return Array.isArray(resp.data) ? resp.data : resp.data?.data || [];
}

async function main() {
  const warnings = [];
  if (!API_KEY) {
    const msg = 'ODDSPAPI_API_KEY secret is missing in GitHub Actions (Settings -> Secrets and variables -> Actions).';
    await writeJson(OUTPUT_PATH, { status: 'error', error: msg, lastUpdated: new Date().toISOString(), games: [], historical: [], props: [], account: null, warnings: [msg] });
    process.exit(1);
  }

  console.log(`Edgeboard Ultra-Saver | mode=${UPDATE_MODE} | leagues=${SELECTED_LEAGUES.join(',')} | maxBooks=${MAX_BOOKS} | creditCap=${MAX_CREDITS_PER_RUN}`);

  const prevDashboard = await readJson(OUTPUT_PATH, {});
  const participantsCache = await readJson(PARTICIPANTS_CACHE_PATH, {});
  let knownFixtures = await readJson(KNOWN_FIXTURES_PATH, {});
  const etagStore = await readJson(HIST_ETAG_PATH, {});
  const bookAccessCache = await readJson(BOOK_ACCESS_CACHE_PATH, {});
  const scoresCache = await readJson(SCORES_CACHE_PATH, {});
  const gameLogs = await readJson(GAME_LOGS_PATH, {});

  // Seed knownFixtures with anything already in prevDashboard
  for (const h of prevDashboard.historical || []) {
    if (h.fixtureId && !knownFixtures[h.fixtureId]) {
      knownFixtures[h.fixtureId] = {
        fixtureId: h.fixtureId,
        sport: h.sport,
        participant1Name: h.homeTeam,
        participant2Name: h.awayTeam,
        startTime: h.startTime,
        statusId: 2,
      };
    }
  }

  // 1. Account & quota check (0 credits)
  let accountSummary = null;
  try {
    const acctResp = await apiGet('/account');
    accountSummary = summarizeAccount(acctResp.data);
    console.log(
      `Account (0 req): used=${accountSummary?.requestCount}/${accountSummary?.requestLimit}, books=${accountSummary?.bookmakers?.length}, props=${accountSummary?.playerPropBookCount}`
    );
  } catch (err) {
    warnings.push(`Account check failed: ${sanitize(err.message)}`);
  }

  let quotaExhausted =
    accountSummary?.requestLimit != null &&
    accountSummary?.requestCount != null &&
    accountSummary.requestCount >= accountSummary.requestLimit;

  // 2. Market catalog (90-day cache — 0 req on steady-state runs)
  let marketCatalog = await getMarketCatalog(warnings, quotaExhausted);

  let games = [];
  let allProps = [];
  const booksQueried = [];

  // 3A. ULTRA-SAVER MODE: GET /v4/odds-by-tournaments (1 req per book across ALL selected leagues!)
  if (UPDATE_MODE === 'ultra_saver' && !quotaExhausted && SELECTED_LEAGUES.length > 0) {
    const candidates = chooseCandidateBooks(accountSummary, bookAccessCache);
    const mergedFixtures = new Map();
    const cutoffMs = Date.now() - 15 * 60 * 1000;

    for (const slug of candidates) {
      if (booksQueried.length >= MAX_BOOKS) break;
      if (!canSpend(1)) {
        warnings.push(`Stopped at credit cap (${MAX_CREDITS_PER_RUN} req/run).`);
        break;
      }

      const maxLeaguesPerCall = EXCHANGE_SLUGS.has(slug) ? 3 : 5;
      const tIds = SELECTED_LEAGUES.map((k) => LEAGUE_CONFIG[k].tournamentId);
      const chunks = chunkArray(tIds, maxLeaguesPerCall);
      let slugWorked = false;
      let slugBlocked = false;

      for (const chunk of chunks) {
        if (!canSpend(1)) break;
        try {
          const resp = await apiGet('/odds-by-tournaments', {
            tournamentIds: chunk.join(','),
            bookmaker: slug,
            language: 'en',
          });
          const list = normalizeTournamentOddsResponse(resp.data);
          harvestParticipantsAndFixtures(list, participantsCache, knownFixtures);

          for (const fx of list) {
            if (!fx || !fx.fixtureId) continue;
            const prev = mergedFixtures.get(fx.fixtureId) || {
              ...fx,
              bookmakerOdds: {},
            };
            Object.assign(prev.bookmakerOdds, fx.bookmakerOdds || {});
            mergedFixtures.set(fx.fixtureId, prev);
          }
          slugWorked = true;
          console.log(`odds-by-tournaments [${slug}] tournaments=[${chunk.join(',')}] -> ${list.length} events (1 req)`);
        } catch (err) {
          if (err.code === 'REQUEST_LIMIT_EXCEEDED') {
            quotaExhausted = true;
            break;
          }
          if (err.code === 'RUN_CAP_REACHED') {
            warnings.push(`Stopped at credit cap (${MAX_CREDITS_PER_RUN} req/run).`);
            break;
          }
          if (err.status === 403) {
            const msgLow = String(err.message || '').toLowerCase();
            if (!msgLow.includes('sport') && !msgLow.includes('invalid number of bookmakers')) {
              bookAccessCache[slug] = { blockedAt: new Date().toISOString(), reason: err.code || '403' };
              warnings.push(`Skipped restricted book '${slug}' (cached 30d to save credits).`);
            } else {
              warnings.push(`odds-by-tournaments [${slug}] 403: ${sanitize(err.message)}`);
            }
            slugBlocked = true;
            break;
          }
          if (err.status === 404) {
            slugWorked = false;
          } else {
            warnings.push(`odds-by-tournaments [${slug}]: ${sanitize(err.message)}`);
          }
        }
      }

      if (quotaExhausted) break;
      if (slugBlocked) continue;
      if (slugWorked) booksQueried.push(slug);
    }

    // One-time lazy team-name lookup ONLY for leagues that have unknown participantIds
    const upcomingRaw = [...mergedFixtures.values()]
      .filter((fx) => fx && fx.statusId === 0 && fx.startTime && new Date(fx.startTime).getTime() >= cutoffMs)
      .sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime());

    const leaguesNeedingNames = new Set();
    for (const fx of upcomingRaw) {
      const leagueKey = TOURNAMENT_TO_LEAGUE[String(fx.tournamentId)];
      if (!leagueKey) continue;
      const missing1 = fx.participant1Id != null && !fx.participant1Name && !participantsCache[String(fx.participant1Id)];
      const missing2 = fx.participant2Id != null && !fx.participant2Name && !participantsCache[String(fx.participant2Id)];
      if (missing1 || missing2) leaguesNeedingNames.add(leagueKey);
    }

    if (leaguesNeedingNames.size === 0 && upcomingRaw.length > 0) {
      cacheHits.push('team-names');
      console.log('Cache hit: all team names loaded locally (0 req)');
    }

    for (const leagueKey of leaguesNeedingNames) {
      if (quotaExhausted || !canSpend(1)) break;
      try {
        const list = await fetchLeagueFixturesAll(LEAGUE_CONFIG[leagueKey], null);
        const { addedNames, addedFixtures } = harvestParticipantsAndFixtures(list, participantsCache, knownFixtures);
        console.log(`One-time team-name sync [${leagueKey}]: +${addedNames} teams, +${addedFixtures} fixtures (1 req, cached permanently)`);
      } catch (err) {
        if (err.code === 'REQUEST_LIMIT_EXCEEDED') quotaExhausted = true;
        else if (err.code !== 'RUN_CAP_REACHED') warnings.push(`Team names [${leagueKey}]: ${sanitize(err.message)}`);
      }
    }

    // Parse merged upcoming board
    for (const fx of upcomingRaw.slice(0, MAX_OUTPUT_GAMES)) {
      const leagueKey = TOURNAMENT_TO_LEAGUE[String(fx.tournamentId)];
      if (!leagueKey) continue;
      const cfg = LEAGUE_CONFIG[leagueKey];
      const { game, props } = parseFixtureOdds(fx, fx, leagueKey, cfg, marketCatalog, participantsCache);
      if (game.markets.length > 0) games.push(game);
      for (const p of props) {
        allProps.push({
          ...p,
          hitRates: calculateHitRates(gameLogs[p.playerId] || [], p.line, p.side, p.opponentID),
        });
      }
    }
  }

  // 3B. LEGACY FULL-BOARD MODE (only if explicitly selected; higher credit cost)
  if (UPDATE_MODE === 'full_board' && !quotaExhausted && MAX_UPCOMING_FULL_BOARD > 0) {
    for (const leagueKey of SELECTED_LEAGUES) {
      if (!canSpend(1)) break;
      const cfg = LEAGUE_CONFIG[leagueKey];
      let upcoming = [];
      try {
        const list = await fetchLeagueFixturesAll(cfg, 0);
        harvestParticipantsAndFixtures(list, participantsCache, knownFixtures);
        const cutoff = Date.now() - 15 * 60 * 1000;
        upcoming = list
          .filter((f) => f && f.startTime && new Date(f.startTime).getTime() >= cutoff)
          .sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime())
          .slice(0, MAX_UPCOMING_FULL_BOARD);
      } catch (err) {
        if (err.code === 'REQUEST_LIMIT_EXCEEDED') { quotaExhausted = true; break; }
        if (err.code !== 'RUN_CAP_REACHED' && err.status !== 404) warnings.push(`${leagueKey} fixtures: ${sanitize(err.message)}`);
        continue;
      }

      for (const fx of upcoming) {
        if (!canSpend(1)) { warnings.push(`Stopped at credit cap (${MAX_CREDITS_PER_RUN} req/run).`); break; }
        try {
          const oddsResp = await apiGet('/odds', { fixtureId: fx.fixtureId });
          const { game, props } = parseFixtureOdds(fx, oddsResp.data, leagueKey, cfg, marketCatalog, participantsCache);
          if (game.markets.length > 0) games.push(game);
          for (const p of props) {
            allProps.push({
              ...p,
              hitRates: calculateHitRates(gameLogs[p.playerId] || [], p.line, p.side, p.opponentID),
            });
          }
        } catch (err) {
          if (err.code === 'REQUEST_LIMIT_EXCEEDED') { quotaExhausted = true; break; }
          if (err.code !== 'RUN_CAP_REACHED') warnings.push(`${leagueKey} ${fx.fixtureId}: ${sanitize(err.message)}`);
        }
      }
      if (quotaExhausted) break;
    }
    booksQueried.push('all-books (/v4/odds)');
  }

  // Optional one-time backfill of finished fixtures (OFF by default to save 1 req/league!)
  if (SEED_HISTORY && UPDATE_MODE !== 'history_only' && !quotaExhausted) {
    for (const leagueKey of SELECTED_LEAGUES) {
      if (!canSpend(1)) break;
      try {
        const list = await fetchLeagueFixturesAll(LEAGUE_CONFIG[leagueKey], 2);
        harvestParticipantsAndFixtures(list, participantsCache, knownFixtures);
        console.log(`Seeded ${list.length} settled [${leagueKey}] fixtures (1 req)`);
      } catch (err) {
        if (err.code === 'REQUEST_LIMIT_EXCEEDED') quotaExhausted = true;
        else if (err.code !== 'RUN_CAP_REACHED' && err.status !== 404) warnings.push(`Seed history [${leagueKey}]: ${sanitize(err.message)}`);
      }
    }
  }

  // 4. FREE Historical Odds on settled fixtures from local ledger (0 credits!)
  const histBooks = pickHistoricalBooks(accountSummary);
  const prevHistById = {};
  for (const h of prevDashboard.historical || []) prevHistById[h.fixtureId] = h;
  const historical = [];

  if (MAX_SETTLED_PER_LEAGUE > 0) {
    const nowMs = Date.now();
    for (const leagueKey of SELECTED_LEAGUES) {
      const cfg = LEAGUE_CONFIG[leagueKey];
      const candidates = Object.values(knownFixtures)
        .filter((f) => f && f.sport === leagueKey && f.startTime && (
          f.statusId === 2 || new Date(f.startTime).getTime() + SETTLED_BUFFER_MS <= nowMs
        ))
        .sort((a, b) => new Date(b.startTime).getTime() - new Date(a.startTime).getTime())
        .slice(0, MAX_SETTLED_PER_LEAGUE);

      for (const fx of candidates) {
        const team = resolveTeamMeta(fx, participantsCache);
        const startMs = new Date(fx.startTime).getTime();

        // Optional scores (OFF by default to save 1 req/game; cached permanently once fetched)
        let scoreSummary = scoresCache[fx.fixtureId] || prevHistById[fx.fixtureId]?.scoreSummary || null;
        if (!scoreSummary && INCLUDE_SCORES && UPDATE_MODE !== 'history_only' && !quotaExhausted && canSpend(1)) {
          try {
            const scResp = await apiGet('/scores', { fixtureId: fx.fixtureId });
            scoreSummary = formatScoreSummary(scResp.data, team);
            if (scoreSummary) scoresCache[fx.fixtureId] = scoreSummary;
          } catch {
            // safe to ignore
          }
        }

        // Reuse immutable settled history (>24h old) to keep workflow fast & clean
        const existingHist = prevHistById[fx.fixtureId];
        if (existingHist && existingHist.outcomes?.length && nowMs - startMs > 24 * 60 * 60 * 1000) {
          historical.push({ ...existingHist, scoreSummary: scoreSummary || existingHist.scoreSummary || null });
          continue;
        }

        const mlMeta = marketCatalog[String(cfg.mlMarketId)];
        const outcomesMeta = mlMeta?.outcomes?.length >= 2
          ? mlMeta.outcomes
          : [
              { outcomeId: cfg.mlMarketId, outcomeName: '1' },
              { outcomeId: cfg.mlMarketId + 1, outcomeName: '2' },
            ];

        const histOutcomes = [];
        for (const oMeta of outcomesMeta.slice(0, 2)) {
          try {
            const res = await fetchHistoricalOutcomeSeries(fx.fixtureId, oMeta.outcomeId, histBooks, etagStore);
            if (res.notModified && existingHist) {
              const prevOut = (existingHist.outcomes || []).find((o) => String(o.outcomeId) === String(oMeta.outcomeId));
              if (prevOut) {
                histOutcomes.push(prevOut);
                continue;
              }
            }
            if (res.series && Object.keys(res.series).length) {
              const label =
                String(oMeta.outcomeName) === '1'
                  ? team.homeName
                  : String(oMeta.outcomeName) === '2'
                  ? team.awayName
                  : oMeta.outcomeName;
              histOutcomes.push({
                outcomeId: String(oMeta.outcomeId),
                marketName: mlMeta?.marketName || 'Moneyline',
                outcomeName: label,
                series: res.series,
              });
            }
          } catch (err) {
            // 403/404 on unsettled games is expected on free tier — skip silently
            if (err.status !== 404 && err.status !== 403) {
              warnings.push(`History ${leagueKey} ${fx.fixtureId}: ${sanitize(err.message)}`);
            }
          }
        }

        if (histOutcomes.length) {
          historical.push({
            sport: leagueKey,
            fixtureId: fx.fixtureId,
            matchup: `${team.awayName} @ ${team.homeName}`,
            homeTeam: team.homeName,
            awayTeam: team.awayName,
            startTime: fx.startTime,
            scoreSummary,
            outcomes: histOutcomes,
          });
        }
      }
    }
  }

  // Persist all caches so subsequent runs stay ultra-cheap
  knownFixtures = pruneKnownFixtures(knownFixtures);
  await writeJson(PARTICIPANTS_CACHE_PATH, participantsCache);
  await writeJson(KNOWN_FIXTURES_PATH, knownFixtures);
  await writeJson(HIST_ETAG_PATH, etagStore);
  await writeJson(BOOK_ACCESS_CACHE_PATH, bookAccessCache);
  await writeJson(SCORES_CACHE_PATH, scoresCache);

  // Re-check /v4/account so UI shows exact post-run quota (0 credits)
  try {
    const finalAcct = await apiGet('/account');
    accountSummary = summarizeAccount(finalAcct.data);
  } catch {
    // keep earlier summary
  }

  // Keep previous live odds intact during history_only or quota_exceeded runs
  const keepPrevOdds = UPDATE_MODE === 'history_only' || (quotaExhausted && !games.length);
  const finalGames = keepPrevOdds && Array.isArray(prevDashboard.games) ? prevDashboard.games : games;
  const finalProps = keepPrevOdds && Array.isArray(prevDashboard.props) ? prevDashboard.props : allProps;
  const finalHistorical = historical.length ? historical : (prevDashboard.historical || []);
  const status = quotaExhausted ? 'quota_exceeded' : 'live';

  const lastRunStats = {
    mode: UPDATE_MODE,
    creditsUsed: creditsUsedThisRun,
    maxCreditsCap: MAX_CREDITS_PER_RUN,
    breakdown: billableBreakdown,
    booksQueried,
    cacheHits,
    knownFixtureCount: Object.keys(knownFixtures).length,
    cachedTeamCount: Object.keys(participantsCache).length,
  };

  await writeJson(OUTPUT_PATH, {
    status,
    lastUpdated: new Date().toISOString(),
    leagues: SELECTED_LEAGUES,
    lastRunStats,
    account: accountSummary,
    games: finalGames,
    historical: finalHistorical,
    props: finalProps,
    warnings,
  });

  console.log(
    `DONE | mode=${UPDATE_MODE} | creditsUsedThisRun=${creditsUsedThisRun}/${MAX_CREDITS_PER_RUN} | breakdown=${JSON.stringify(billableBreakdown)} | caches=${cacheHits.join(',') || 'none'} | games=${finalGames.length} | historical=${finalHistorical.length} | account=${accountSummary?.requestCount}/${accountSummary?.requestLimit}`
  );
}

main().catch(async (err) => {
  const cleanErr = sanitize(err.message);
  console.error('Fatal error:', cleanErr);
  await writeJson(OUTPUT_PATH, {
    status: 'error',
    error: cleanErr,
    lastUpdated: new Date().toISOString(),
    games: [],
    historical: [],
    props: [],
    account: null,
    warnings: [cleanErr],
  });
  process.exit(1);
});
