// scripts/update-props.js
import fs from 'node:fs/promises';
import path from 'node:path';

const ODDSPAPI_BASE = 'https://api.oddspapi.io/v4';
const API_KEY = process.env.ODDSPAPI_API_KEY;
const OUTPUT_PATH = path.join(process.cwd(), 'data', 'props.json');

const BOOKMAKERS = process.env.ODDSPAPI_BOOKMAKERS || 'fanduel,hardrockbet,caesars,betrivers';
const MAX_FIXTURES_PER_SPORT = 6; // Protects API quota and keeps runs fast

const SPORTS = [
  { key: 'NBA', sportId: 11 },
  { key: 'NFL', sportId: 14 },
];

if (!API_KEY) {
  console.error('Error: ODDSPAPI_API_KEY is missing.');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseOddsPapiProps(fixture, sportKey) {
  const props = [];
  const bookmakerOdds = fixture?.bookmakerOdds || {};

  for (const [bookmaker, bkData] of Object.entries(bookmakerOdds)) {
    const markets = bkData?.markets || {};

    for (const [marketId, market] of Object.entries(markets)) {
      const outcomes = market?.outcomes || {};

      for (const [, outcome] of Object.entries(outcomes)) {
        const players = outcome?.players || {};

        for (const [playerId, playerData] of Object.entries(players)) {
          if (playerId === '0' || !playerData?.playerName) continue;

          const price = playerData.price ?? null;
          const line = Number(playerData.handicap ?? playerData.point ?? NaN);
          const side = String(outcome.name || '').toLowerCase().includes('under') ? 'under' : 'over';

          props.push({
            sport: sportKey,
            fixtureId: fixture?.fixtureId || null,
            bookmaker,
            marketId,
            marketLabel: market?.name || `Market ${marketId}`,
            playerId,
            playerName: playerData.playerName,
            side,
            line: Number.isNaN(line) ? null : line,
            price,
            opponentID: fixture?.participant2Id || null,
          });
        }
      }
    }
  }

  return props;
}

function calculateHitRates(gameLogs, line, side = 'over', currentOpponentID = null) {
  const empty = { hits: 0, total: 0, pct: null };
  if (typeof line !== 'number' || Number.isNaN(line)) {
    return { L5: empty, L10: empty, L15: empty, H2H: empty, season: empty };
  }

  const valid = (gameLogs || []).filter((g) => typeof g.value === 'number' && !Number.isNaN(g.value));
  const grade = (games) => {
    const decided = games.filter((g) => g.value !== line);
    if (!decided.length) return empty;
    const hits = decided.filter((g) => (side === 'over' ? g.value > line : g.value < line)).length;
    return { hits, total: decided.length, pct: Math.round((hits / decided.length) * 100) };
  };

  const h2h = currentOpponentID ? valid.filter((g) => g.opponentID === currentOpponentID) : [];
  return {
    L5: grade(valid.slice(0, 5)),
    L10: grade(valid.slice(0, 10)),
    L15: grade(valid.slice(0, 15)),
    H2H: grade(h2h),
    season: grade(valid),
  };
}

async function loadGameLogs() {
  try {
    const raw = await fs.readFile(path.join(process.cwd(), 'data', 'game-logs.json'), 'utf8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function fetchFixturesForSport(sportId) {
  const url = `${ODDSPAPI_BASE}/fixtures?sportId=${sportId}&hasOdds=true&apiKey=${encodeURIComponent(API_KEY)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Fixtures HTTP ${res.status} for sportId ${sportId}`);
  const data = await res.json();
  const list = Array.isArray(data) ? data : data?.data || [];
  return list.slice(0, MAX_FIXTURES_PER_SPORT);
}

async function fetchFixtureOdds(fixtureId) {
  const url = `${ODDSPAPI_BASE}/odds?fixtureId=${encodeURIComponent(fixtureId)}&bookmakers=${encodeURIComponent(BOOKMAKERS)}&apiKey=${encodeURIComponent(API_KEY)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Odds HTTP ${res.status} for fixture ${fixtureId}`);
  return res.json();
}

async function main() {
  const gameLogsByPlayerId = await loadGameLogs();
  const allProps = [];

  for (const sport of SPORTS) {
    console.log(`Fetching ${sport.key} (sportId ${sport.sportId}) fixtures...`);
    let fixtures = [];
    try {
      fixtures = await fetchFixturesForSport(sport.sportId);
    } catch (err) {
      console.warn(`Skipping ${sport.key} fixtures:`, err.message);
      continue;
    }

    for (const fx of fixtures) {
      const fixtureId = fx.fixtureId || fx.id;
      if (!fixtureId) continue;

      await sleep(1100); // Respect OddsPapi 1 req/sec rate limit
      try {
        const oddsData = await fetchFixtureOdds(fixtureId);
        const parsed = parseOddsPapiProps(oddsData, sport.key);
        for (const prop of parsed) {
          const logs = gameLogsByPlayerId[prop.playerId] || [];
          allProps.push({
            ...prop,
            hitRates: calculateHitRates(logs, prop.line, prop.side, prop.opponentID),
          });
        }
      } catch (err) {
        console.warn(`Skipping ${sport.key} fixture ${fixtureId}:`, err.message);
      }
    }
  }

  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await fs.writeFile(
    OUTPUT_PATH,
    JSON.stringify(
      {
        status: allProps.length > 0 ? 'live' : 'waiting_for_props',
        sports: ['NBA', 'NFL'],
        lastUpdated: new Date().toISOString(),
        propCount: allProps.length,
        props: allProps,
      },
      null,
      2
    )
  );

  console.log(`Saved ${allProps.length} NBA/NFL player props to ${OUTPUT_PATH}`);
}

main().catch((err) => {
  console.error('Update failed:', err);
  process.exit(1);
});
