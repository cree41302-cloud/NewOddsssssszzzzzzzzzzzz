// scripts/update-props.js
const fs = require('node:fs/promises');
const path = require('node:path');

const ODDSPAPI_BASE = 'https://api.oddspapi.io/v4';
const API_KEY = process.env.ODDSPAPI_API_KEY;
const OUTPUT_PATH = path.join(process.cwd(), 'data', 'props.json');

// Optional: set ODDSPAPI_BOOKMAKERS in Actions env to limit books; leave blank to pull all books on your plan
const BOOKMAKERS = (process.env.ODDSPAPI_BOOKMAKERS || '').trim();
const MAX_FIXTURES_PER_LEAGUE = Number(process.env.MAX_FIXTURES_PER_LEAGUE || 3);

// Confirmed OddsPapi tournamentIds
const LEAGUES = [
  { key: 'NBA', tournamentId: 132 },
  { key: 'NFL', tournamentId: 31 },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function writePayload(payload) {
  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await fs.writeFile(OUTPUT_PATH, JSON.stringify(payload, null, 2));
}

async function apiGet(endpoint, params = {}) {
  const url = new URL(`${ODDSPAPI_BASE}${endpoint}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  url.searchParams.set('apiKey', API_KEY);

  const res = await fetch(url.toString());
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 300) };
  }

  if (!res.ok) {
    throw new Error(`${endpoint} HTTP ${res.status}: ${JSON.stringify(json)}`);
  }
  return json;
}

async function loadGameLogs() {
  try {
    const raw = await fs.readFile(path.join(process.cwd(), 'data', 'game-logs.json'), 'utf8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function buildMarketCatalog(marketsArray) {
  const markets = {};
  for (const m of Array.isArray(marketsArray) ? marketsArray : []) {
    const outcomes = {};
    for (const o of m.outcomes || []) {
      outcomes[String(o.outcomeId)] = o.outcomeName || String(o.outcomeId);
    }
    markets[String(m.marketId)] = {
      marketName: m.marketName || `Market ${m.marketId}`,
      playerProp: Boolean(m.playerProp),
      handicap: typeof m.handicap === 'number' ? m.handicap : null,
      outcomes,
    };
  }
  return markets;
}

function inferSide(outcomeName) {
  const lower = String(outcomeName || '').toLowerCase();
  if (lower.includes('under')) return 'under';
  if (lower.includes('over') || /\d+\+/.test(lower)) return 'over';
  return 'other';
}

function parseLine(marketHandicap, outcomeName) {
  if (typeof marketHandicap === 'number' && !Number.isNaN(marketHandicap) && marketHandicap !== 0) {
    return marketHandicap;
  }
  // Handle ladder/milestone outcomes like "20+" -> 19.5 or text lines like "Over 24.5"
  const plusMatch = String(outcomeName || '').match(/(\d+(?:\.\d+)?)\+/);
  if (plusMatch) return Number(plusMatch[1]) - 0.5;
  const numMatch = String(outcomeName || '').match(/(\d+(?:\.\d+)?)/);
  if (numMatch) return Number(numMatch[1]);
  return null;
}

function parseOddsPapiProps(fixture, leagueKey, marketCatalog) {
  const props = [];
  const bookmakerOdds = fixture?.bookmakerOdds || {};

  for (const [bookmaker, bkData] of Object.entries(bookmakerOdds)) {
    const markets = bkData?.markets || {};

    for (const [marketId, market] of Object.entries(markets)) {
      const meta = marketCatalog[String(marketId)] || {
        marketName: `Market ${marketId}`,
        handicap: null,
        outcomes: {},
      };
      const outcomes = market?.outcomes || {};

      for (const [outcomeId, outcome] of Object.entries(outcomes)) {
        const outcomeName = meta.outcomes[String(outcomeId)] || String(outcomeId);
        const players = outcome?.players || {};

        for (const [playerId, playerData] of Object.entries(players)) {
          // Skip team/game lines ("0"), missing names, inactive or invalid prices
          if (playerId === '0' || !playerData?.playerName) continue;
          if (playerData.active === false) continue;
          if (typeof playerData.price !== 'number' || playerData.price <= 1) continue;

          props.push({
            sport: leagueKey,
            fixtureId: fixture?.fixtureId || null,
            matchup:
              fixture?.participant1Name && fixture?.participant2Name
                ? `${fixture.participant2Name} @ ${fixture.participant1Name}`
                : null,
            startTime: fixture?.startTime || null,
            bookmaker,
            marketId: String(marketId),
            marketLabel: meta.marketName,
            outcomeLabel: outcomeName,
            playerId: String(playerId),
            playerName: playerData.playerName,
            side: inferSide(outcomeName),
            line: parseLine(meta.handicap, outcomeName),
            price: playerData.price,
            priceAmerican: playerData.priceAmerican || null,
            opponentID: fixture?.participant2Id != null ? String(fixture.participant2Id) : null,
          });
        }
      }
    }
  }

  return props;
}

function calculateHitRates(gameLogs, line, side = 'over', currentOpponentID = null) {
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

  const h2h = currentOpponentID
    ? valid.filter((g) => String(g.opponentID) === String(currentOpponentID))
    : [];

  return {
    L5: grade(valid.slice(0, 5)),
    L10: grade(valid.slice(0, 10)),
    L15: grade(valid.slice(0, 15)),
    H2H: grade(h2h),
    season: grade(valid),
  };
}

async function main() {
  if (!API_KEY) {
    const msg = 'ODDSPAPI_API_KEY secret is missing in GitHub Actions.';
    console.error(msg);
    await writePayload({
      status: 'error',
      error: msg,
      lastUpdated: new Date().toISOString(),
      props: [],
    });
    process.exit(1);
  }

  const debug = { leagues: {}, marketCount: 0, fixtureRequests: 0 };

  // 1. Check account entitlements/quota (prints in Actions log)
  try {
    const account = await apiGet('/account');
    console.log('Account info:', JSON.stringify(account));
    debug.account = account;
  } catch (err) {
    console.warn('Could not read /v4/account:', err.message);
    debug.accountWarning = err.message;
  }

  await sleep(1100);

  // 2. Load market catalog (maps marketId/outcomeId -> names & handicaps)
  const rawMarkets = await apiGet('/markets');
  const marketCatalog = buildMarketCatalog(rawMarkets);
  debug.marketCount = Object.keys(marketCatalog).length;
  console.log(`Loaded ${debug.marketCount} markets from /v4/markets`);

  const gameLogsByPlayerId = await loadGameLogs();
  const allProps = [];

  // 3. Fetch NBA & NFL fixtures with odds, then fetch /v4/odds for each
  for (const league of LEAGUES) {
    await sleep(1100);
    let fixtures = [];
    try {
      const resp = await apiGet('/fixtures', {
        tournamentId: league.tournamentId,
        hasOdds: 'true',
      });
      const list = Array.isArray(resp) ? resp : resp?.data || [];
      // Keep only Not Started (0) or Live (1) fixtures
      fixtures = list
        .filter((f) => f.statusId === 0 || f.statusId === 1)
        .slice(0, MAX_FIXTURES_PER_LEAGUE);
      debug.leagues[league.key] = { foundFixtures: fixtures.length, totalReturned: list.length, props: 0 };
      console.log(`${league.key}: ${list.length} total fixtures with odds, querying ${fixtures.length}`);
    } catch (err) {
      debug.leagues[league.key] = { error: err.message };
      console.warn(`${league.key} fixtures error:`, err.message);
      continue;
    }

    for (const fx of fixtures) {
      const fixtureId = fx.fixtureId;
      if (!fixtureId) continue;

      await sleep(1100); // Safely above every OddsPapi endpoint rate limit
      debug.fixtureRequests += 1;
      try {
        const oddsParams = { fixtureId };
        if (BOOKMAKERS) oddsParams.bookmakers = BOOKMAKERS;

        const oddsData = await apiGet('/odds', oddsParams);
        const bookCount = Object.keys(oddsData?.bookmakerOdds || {}).length;
        const parsed = parseOddsPapiProps(oddsData, league.key, marketCatalog);
        console.log(`${league.key} ${fixtureId}: ${bookCount} books, ${parsed.length} active player props`);

        debug.leagues[league.key].props += parsed.length;
        for (const prop of parsed) {
          const logs = gameLogsByPlayerId[prop.playerId] || [];
          allProps.push({
            ...prop,
            hitRates: calculateHitRates(logs, prop.line, prop.side, prop.opponentID),
          });
        }
      } catch (err) {
        console.warn(`${league.key} odds error (${fixtureId}):`, err.message);
        debug.leagues[league.key].lastOddsError = err.message;
      }
    }
  }

  await writePayload({
    status: allProps.length > 0 ? 'live' : 'empty',
    sports: ['NBA', 'NFL'],
    lastUpdated: new Date().toISOString(),
    propCount: allProps.length,
    debug,
    props: allProps,
  });

  console.log(`Saved ${allProps.length} NBA/NFL player props to ${OUTPUT_PATH}`);
}

main().catch(async (err) => {
  console.error('Update failed:', err);
  await writePayload({
    status: 'error',
    error: err.message,
    lastUpdated: new Date().toISOString(),
    props: [],
  });
  process.exit(1);
});
name: Update Edgeboard Props

on:
  workflow_dispatch:

permissions:
  contents: write

jobs:
  fetch-props:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - name: Fetch OddsPapi NBA & NFL props
        env:
          ODDSPAPI_API_KEY: ${{ secrets.ODDSPAPI_API_KEY }}
        run: node scripts/update-props.js
      - name: Commit updated data
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "github-actions[bot]@users.noreply.github.com"
          git add data/props.json
          git diff --quiet && git diff --staged --quiet || git commit -m "Update live OddsPapi NBA/NFL props"
          git push
