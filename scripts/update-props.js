// scripts/update-props.js
import fs from 'node:fs/promises';
import path from 'node:path';

const ODDSPAPI_BASE = 'https://api.oddspapi.io/v4';
const API_KEY = process.env.ODDSPAPI_API_KEY;
const OUTPUT_PATH = path.join(process.cwd(), 'data', 'props.json');

// Customize your target books and fixture IDs here
const BOOKMAKERS = process.env.ODDSPAPI_BOOKMAKERS || 'fanduel,hardrockbet,caesars,betrivers';
const FIXTURE_IDS = (process.env.ODDSPAPI_FIXTURE_IDS || '')
  .split(',')
  .map((id) => id.trim())
  .filter(Boolean);

// Optional friendly labels for OddsPapi market IDs
const MARKET_LABELS = {
  // Example: '101': 'Points', '102': 'Rebounds'
};

if (!API_KEY) {
  console.error('Error: ODDSPAPI_API_KEY environment variable is missing.');
  process.exit(1);
}

/**
 * Parses an OddsPapi /v4/odds fixture payload into flat player prop objects.
 */
function parseOddsPapiProps(fixture) {
  const props = [];
  const bookmakerOdds = fixture?.bookmakerOdds || {};

  for (const [bookmaker, bkData] of Object.entries(bookmakerOdds)) {
    const markets = bkData?.markets || {};

    for (const [marketId, market] of Object.entries(markets)) {
      const outcomes = market?.outcomes || {};

      for (const [outcomeId, outcome] of Object.entries(outcomes)) {
        const players = outcome?.players || {};

        for (const [playerId, playerData] of Object.entries(players)) {
          // Skip team-level markets ("0") and entries without a player name
          if (playerId === '0' || !playerData?.playerName) continue;

          const price = playerData.price ?? null;
          const line = Number(playerData.handicap ?? playerData.point ?? NaN);
          const side = String(outcome.name || '').toLowerCase().includes('under') ? 'under' : 'over';

          props.push({
            fixtureId: fixture?.fixtureId || null,
            bookmaker,
            marketId,
            marketLabel: MARKET_LABELS[marketId] || `Market ${marketId}`,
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

/**
 * Calculates L5, L10, L15, H2H, and Season hit rates against a prop line.
 */
function calculateHitRates(gameLogs, line, side = 'over', currentOpponentID = null) {
  if (typeof line !== 'number' || Number.isNaN(line)) {
    const empty = { hits: 0, total: 0, pct: null };
    return { L5: empty, L10: empty, L15: empty, H2H: empty, season: empty };
  }

  const valid = (gameLogs || []).filter((g) => typeof g.value === 'number' && !Number.isNaN(g.value));

  const grade = (games) => {
    const decided = games.filter((g) => g.value !== line);
    if (!decided.length) return { hits: 0, total: 0, pct: null };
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

/**
 * Loads existing player game logs if you store them in data/game-logs.json.
 * Format: { "<playerId>": [{ "opponentID": "team_123", "value": 27 }] }
 */
async function loadGameLogs() {
  try {
    const raw = await fs.readFile(path.join(process.cwd(), 'data', 'game-logs.json
https://api.oddspapi.io/v4/fixtures?sportId=11&hasOdds=true&apiKey=917f921c-b93a-48ee-b603-7cd5e32ea447
