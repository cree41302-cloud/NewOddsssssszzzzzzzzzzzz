let activeTab = 'probs';
let devigMethod = localStorage.getItem('edgeboard_devig') || 'power';
const devigSelect = document.getElementById('devig-select');
if (devigSelect) devigSelect.value = devigMethod;
const DATA_URL = './data/dashboard.json';
const LEGACY_URL = './data/props.json';

const SHARP_PRIORITY = ['pinnacle', 'pinnacle+30', 'singbet', 'sbobet', 'betfair-ex', 'draftkings', 'fanduel'];
const CHART_COLORS = ['#10b981', '#3b82f6', '#f59e0b', '#a855f7', '#ef4444'];

let dashboard = null;
let activeTab = 'odds';
let oddsFormat = localStorage.getItem('edgeboard_odds_fmt') || 'american';
let selectedSharpBook = 'auto';

// DOM refs
const statusBadge = document.getElementById('status-badge');
const refreshBtn = document.getElementById('refresh-btn');
const diagnosticBanner = document.getElementById('diagnostic-banner');
const viewSummary = document.getElementById('view-summary');
const lastUpdatedEl = document.getElementById('last-updated');
const filterBar = document.getElementById('filter-bar');

const searchInput = document.getElementById('search-input');
const sportFilter = document.getElementById('sport-filter');
const marketFilter = document.getElementById('market-filter');
const sharpSelect = document.getElementById('sharp-book-select');
const activeOnlyToggle = document.getElementById('active-only-toggle');

const minEdgeInput = document.getElementById('min-edge-input');
const arbStakeInput = document.getElementById('arb-stake-input');

const historyFixtureSelect = document.getElementById('history-fixture-select');
const historyOutcomeSelect = document.getElementById('history-outcome-select');
const historyScoreBar = document.getElementById('history-score-bar');
const chartTitle = document.getElementById('chart-title');
const chartSubtitle = document.getElementById('chart-subtitle');
const chartLegend = document.getElementById('chart-legend');
const chartContainer = document.getElementById('chart-container');
const chartTooltip = document.getElementById('chart-tooltip');
const historyTbody = document.getElementById('history-tbody');

const bookSearchInput = document.getElementById('book-search-input');
const bookCapFilter = document.getElementById('book-cap-filter');

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function safeUrl(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.href;
  } catch {}
  return null;
}

function formatPrice(quote) {
  if (!quote) return '—';
  const dec = Number(typeof quote === 'object' ? quote.price : quote);
  if (!Number.isFinite(dec) || dec <= 1) return '—';

  if (oddsFormat === 'decimal') return dec.toFixed(3).replace(/0$/, '');
  if (oddsFormat === 'fractional') {
    if (typeof quote === 'object' && quote.priceFractional) return String(quote.priceFractional);
    const num = Math.round((dec - 1) * 100);
    return `${num}/100`;
  }
  // American
  if (typeof quote === 'object' && quote.priceAmerican) {
    const s = String(quote.priceAmerican).trim();
    if (/^[+-]\d+$/.test(s)) return s;
    if (/^\d+$/.test(s)) return `+${s}`;
    if (/^-\d+$/.test(s)) return s;
  }
  return dec >= 2 ? `+${Math.round((dec - 1) * 100)}` : `${Math.round(-100 / (dec - 1))}`;
}

function formatTimeShort(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function formatUtcReset() {
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0));
  return next.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' (00:00 UTC)';
}

function sportClass(sport) {
  const s = String(sport || '').toLowerCase();
  if (s === 'nfl') return 'sport-pill nfl';
  if (s === 'mlb') return 'sport-pill mlb';
  if (s === 'nhl') return 'sport-pill nhl';
  return 'sport-pill';
}

function classifyMarketCategory(m) {
  if (m.category && ['moneyline', 'spread', 'total'].includes(m.category)) return m.category;
  const txt = `${m.marketType || ''} ${m.marketName || ''}`.toLowerCase();
  if (m.marketType === '1x2' || /moneyline|winner|full time result/.test(txt)) return 'moneyline';
  if (/spread|handicap|\bah\b/.test(txt)) return 'spread';
  if (/total|over\/under|\bo\/u\b/.test(txt)) return 'total';
  return 'other';
}

function devigPrices(pricesArray) {
  const implied = pricesArray.map((p) => 1 / p);
  const rawSum = implied.reduce((a, b) => a + b, 0);
  const vigPct = (rawSum - 1) * 100;

  if (devigMethod === 'power' && Math.abs(rawSum - 1) > 1e-6) {
    // Solve sum((1/d_i)^k) = 1 via binary search (corrects favorite-longshot bias)
    let lo = 0.05;
    let hi = 10;
    for (let i = 0; i < 60; i++) {
      const mid = (lo + hi) / 2;
      const s = implied.reduce((acc, q) => acc + Math.pow(q, mid), 0);
      if (s > 1) lo = mid;
      else hi = mid;
    }
    const k = (lo + hi) / 2;
    const powered = implied.map((q) => Math.pow(q, k));
    const norm = powered.reduce((a, b) => a + b, 0);
    return { probs: powered.map((v) => v / norm), vigPct };
  }

  return { probs: implied.map((q) => q / rawSum), vigPct };
}

function resolveSharpBook(market, availableBooks, activeOnly = true) {
  const outcomeIds = (market.outcomes || []).map((o) => String(o.outcomeId));
  const isComplete = (slug) => {
    const entry = getQuotesForBook(market, slug, activeOnly);
    return Boolean(entry && outcomeIds.length >= 2 && outcomeIds.every((oid) => entry.prices?.[oid]?.price > 1));
  };

  if (selectedSharpBook !== 'auto' && isComplete(selectedSharpBook)) {
    return selectedSharpBook;
  }
  for (const candidate of SHARP_PRIORITY) {
    if (isComplete(candidate)) return candidate;
  }
  for (const b of availableBooks) {
    if (/pinnacle|singbet|sbobet/i.test(b) && isComplete(b)) return b;
  }

  // Fallback for 1-book Ultra-Saver runs: pick complete active book with lowest vig
  let bestSlug = null;
  let bestAbsVig = Infinity;
  for (const slug of Object.keys(market.books || {})) {
    if (!isComplete(slug)) continue;
    const entry = market.books[slug];
    const sum = outcomeIds.reduce((acc, oid) => acc + 1 / entry.prices[oid].price, 0);
    const diff = Math.abs(sum - 1);
    if (diff < bestAbsVig) {
      bestAbsVig = diff;
      bestSlug = slug;
    }
  }
  return bestSlug;
}

function getAllActiveBooksInGames(games) {
  const set = new Set();
  for (const g of games || []) {
    for (const m of g.markets || []) {
      for (const b of Object.keys(m.books || {})) set.add(b);
    }
  }
  return [...set].sort();
}

function resolveSharpBook(market, availableBooks) {
  if (selectedSharpBook !== 'auto' && market.books?.[selectedSharpBook]) {
    return selectedSharpBook;
  }
  for (const candidate of SHARP_PRIORITY) {
    if (market.books?.[candidate]) return candidate;
  }
  // Fallback: match partial like "pinnacle"
  for (const b of availableBooks) {
    if (/pinnacle|singbet|sbobet/i.test(b) && market.books?.[b]) return b;
  }
  return null;
}

function getQuotesForBook(market, bookSlug, activeOnly) {
  const entry = market.books?.[bookSlug];
  if (!entry) return null;
  if (activeOnly && entry.bookmakerIsActive === false) return null;
  if (entry.suspended) return null;
  return entry;
}

const sharpBook = resolveSharpBook(market, allBooks, activeOnly);
  const sharpEntry = sharpBook ? getQuotesForBook(market, sharpBook, activeOnly) : null;
  let fairProbs = null;
  let sharpVigPct = null;

  if (sharpEntry && outcomeIds.every((oid) => sharpEntry.prices?.[oid]?.price > 1)) {
    const pricesArr = outcomeIds.map((oid) => sharpEntry.prices[oid].price);
    const res = devigPrices(pricesArr);
    sharpVigPct = res.vigPct;
    fairProbs = {};
    outcomeIds.forEach((oid, idx) => {
      fairProbs[oid] = res.probs[idx];
    });
  }
    }
  }

  if (!hasAnyBook) return null;

  // Check if all outcomes have a best quote (for hold / arb calculation)
  const complete = outcomeIds.every((oid) => bestByOutcome[oid]);
  let bestImpliedSum = null;
  let arbRoiPct = null;
  if (complete) {
    bestImpliedSum = outcomeIds.reduce((acc, oid) => acc + 1 / bestByOutcome[oid].price, 0);
    if (bestImpliedSum < 1) {
      arbRoiPct = ((1 / bestImpliedSum) - 1) * 100;
    }
  }

  // Sharp book de-vig (multiplicative)
  const sharpBook = resolveSharpBook(market, allBooks);
  const sharpEntry = sharpBook ? getQuotesForBook(market, sharpBook, activeOnly) : null;
  let fairProbs = null;
  let sharpVigPct = null;

  if (sharpEntry && outcomeIds.every((oid) => sharpEntry.prices?.[oid]?.price > 1)) {
    const rawSum = outcomeIds.reduce((acc, oid) => acc + 1 / sharpEntry.prices[oid].price, 0);
    sharpVigPct = (rawSum - 1) * 100;
    fairProbs = {};
    for (const oid of outcomeIds) {
      fairProbs[oid] = (1 / sharpEntry.prices[oid].price) / rawSum;
    }
  }

  return { outcomeIds, bestByOutcome, bestImpliedSum, arbRoiPct, sharpBook, fairProbs, sharpVigPct };
}

function getFilteredGames() {
  const games = dashboard?.games || [];
  const q = searchInput.value.trim().toLowerCase();
  const sport = sportFilter.value;
  const cat = marketFilter.value;
  const activeOnly = activeOnlyToggle.checked;

  return games
    .filter((g) => sport === 'all' || g.sport === sport)
    .map((g) => {
      const markets = (g.markets || []).filter((m) => {
        if (cat !== 'all' && classifyMarketCategory(m) !== cat) return false;
        if (q) {
          const booksStr = Object.keys(m.books || {}).join(' ');
          const hay = `${g.matchup || ''} ${g.sport || ''} ${m.marketName || ''} ${m.period || ''} ${booksStr}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        const anyBook = Object.entries(m.books || {}).some(([, e]) => {
          if (activeOnly && e.bookmakerIsActive === false) return false;
          return !e.suspended && Object.keys(e.prices || {}).length > 0;
        });
        return anyBook;
      });
      return { ...g, markets };
    })
    .filter((g) => g.markets.length > 0);
}

function computeAllEdgesAndArbs(games) {
  const activeOnly = activeOnlyToggle.checked;
  const allBooks = getAllActiveBooksInGames(dashboard?.games || []);
  const minEdge = Number(minEdgeInput.value);
  const arbs = [];
  const evs = [];

  for (const g of games) {
    for (const m of g.markets) {
      const stats = computeMarketAnalytics(m, activeOnly, allBooks);
      if (!stats) continue;

      if (stats.arbRoiPct !== null && stats.arbRoiPct > 0.01) {
        const legs = (m.outcomes || []).map((o) => {
          const best = stats.bestByOutcome[String(o.outcomeId)];
          return {
            outcomeName: o.outcomeName || String(o.outcomeId),
            ...best,
          };
        });
        arbs.push({
          game: g,
          market: m,
          legs,
          impliedSum: stats.bestImpliedSum,
          roiPct: stats.arbRoiPct,
        });
      }

      if (stats.fairProbs && stats.sharpBook) {
        for (const [slug, entry] of Object.entries(m.books || {})) {
          if (slug === stats.sharpBook) continue;
          if (activeOnly && entry.bookmakerIsActive === false) continue;
          if (entry.suspended) continue;

          for (const o of m.outcomes || []) {
            const oid = String(o.outcomeId);
            const q = entry.prices?.[oid];
            const fairProb = stats.fairProbs[oid];
            if (!q || !q.price || q.price <= 1 || !fairProb) continue;

            const impliedSoft = 1 / q.price;
            const edgePct = (fairProb - impliedSoft) * 100;
            const evPct = (fairProb * q.price - 1) * 100;

            if (!Number.isFinite(minEdge) || edgePct >= minEdge) {
              evs.push({
                game: g,
                market: m,
                outcomeName: o.outcomeName || oid,
                book: slug,
                quote: q,
                fixturePath: entry.fixturePath || null,
                sharpBook: stats.sharpBook,
                fairProb,
                edgePct,
                evPct,
              });
            }
          }
        }
      }
    }
  }

  arbs.sort((a, b) => b.roiPct - a.roiPct);
  evs.sort((a, b) => b.evPct - a.evPct);
  return { arbs, evs };
}

function renderKpis(filteredGames, arbs, evs) {
  const acct = dashboard?.account || null;
  const kpiQuota = document.getElementById('kpi-quota');
  const kpiQuotaBar = document.getElementById('kpi-quota-bar');
  const kpiQuotaSub = document.getElementById('kpi-quota-sub');

  if (acct && acct.requestLimit != null) {
    const used = acct.requestCount ?? 0;
    const lim = acct.requestLimit;
    const pct = lim > 0 ? Math.min(100, Math.round((used / lim) * 100)) : 0;
    kpiQuota.textContent = `${used} / ${lim}`;
    kpiQuotaBar.style.width = `${pct}%`;
    kpiQuotaBar.className = pct >= 90 ? 'progress-fill danger' : pct >= 70 ? 'progress-fill warn' : 'progress-fill';
    const lr = dashboard?.lastRunStats;
    const lrText = lr ? ` · Last run: ${lr.creditsUsed} req` : '';
    kpiQuotaSub.textContent = `${Math.max(0, lim - used)} left${lrText} · Resets ${formatUtcReset()}`;
  } else {
    kpiQuota.textContent = '—';
    kpiQuotaBar.style.width = '0%';
    kpiQuotaSub.textContent = 'Run workflow to read /v4/account';
  }

  const allGames = dashboard?.games || [];
  document.getElementById('kpi-games').textContent = String(allGames.length);
  document.getElementById('kpi-books').textContent = acct?.bookmakers?.length
    ? `${acct.bookmakers.length} books on plan`
    : '0 books loaded';

  document.getElementById('kpi-ev').textContent = String(evs.length);
  const activeSharpLabel = selectedSharpBook === 'auto' ? 'sharp reference' : selectedSharpBook;
  document.getElementById('kpi-sharp-sub').textContent = `vs. ${activeSharpLabel}`;

  document.getElementById('kpi-arb').textContent = String(arbs.length);
  const histCount = (dashboard?.historical || []).length;
  document.getElementById('kpi-history').textContent = String(histCount);

  document.getElementById('cnt-odds').textContent = String(filteredGames.length);
  document.getElementById('cnt-edge').textContent = String(arbs.length + evs.length);
  document.getElementById('cnt-history').textContent = String(histCount);
  document.getElementById('cnt-props').textContent = String((dashboard?.props || []).length);
  document.getElementById('cnt-books').textContent = String((acct?.bookmakers || []).length);
}
function fmtPct(p) {
  return Number.isFinite(p) ? `${(p * 100).toFixed(1)}%` : '—';
}

function pickPrimaryAndAlts(markets) {
  if (!markets.length) return { primary: null, alts: [] };
  const idx = markets.findIndex((m) => m.isPrimaryLine);
  const pIdx = idx >= 0 ? idx : 0;
  return {
    primary: markets[pIdx],
    alts: markets.filter((_, i) => i !== pIdx),
  };
}

function buildProbMarketColumn(title, primary, alts, activeOnly, allBooks, colorClass) {
  if (!primary) {
    return `
      <div class="prob-col">
        <div class="prob-col-head"><span>${esc(title)}</span></div>
        <div class="prob-empty">No line posted in snapshot</div>
      </div>
    `;
  }

  const stats = computeMarketAnalytics(primary, activeOnly, allBooks);
  const outcomes = primary.outcomes || [];
  const sharpEntry = stats?.sharpBook ? getQuotesForBook(primary, stats.sharpBook, activeOnly) : null;

  if (!stats || !stats.fairProbs) {
    return `
      <div class="prob-col">
        <div class="prob-col-head"><span>${esc(title)}</span></div>
        <div class="prob-empty">Waiting on complete 2-sided odds</div>
      </div>
    `;
  }

  const isTwoWay = outcomes.length === 2;
  const p0 = stats.fairProbs[String(outcomes[0].outcomeId)] ?? 0;
  const p1 = outcomes[1] ? (stats.fairProbs[String(outcomes[1].outcomeId)] ?? 0) : 0;

  const lineBadge = primary.category === 'total' && primary.handicap
    ? `<span class="prob-line-badge">Line ${esc(primary.handicap)}</span>`
    : primary.category === 'spread' && primary.handicap != null
    ? `<span class="prob-line-badge">${primary.handicap === 0 ? 'PK' : `${primary.handicap > 0 ? '+' : ''}${esc(primary.handicap)}`}</span>`
    : '';

  const splitBar = isTwoWay ? `
    <div class="prob-bar">
      <div class="prob-bar-fill ${colorClass}-a" style="width:${(p0 * 100).toFixed(1)}%"></div>
      <div class="prob-bar-fill ${colorClass}-b" style="width:${(p1 * 100).toFixed(1)}%"></div>
    </div>
  ` : '';

  const rowsHtml = outcomes
    .map((o, idx) => {
      const oid = String(o.outcomeId);
      const prob = stats.fairProbs[oid];
      const fairDec = prob > 0 ? 1 / prob : null;
      const rawQ = sharpEntry?.prices?.[oid];
      const hint = primary.category === 'total'
        ? (o.side === 'over' ? ' (Higher)' : o.side === 'under' ? ' (Lower)' : '')
        : '';
      return `
        <div class="prob-row ${idx === 0 && prob >= (p1 || 0) ? 'is-fav' : idx === 1 && prob > p0 ? 'is-fav' : ''}">
          <div class="prob-name">${esc(o.outcomeName)}${hint ? `<span class="muted"> ${esc(hint)}</span>` : ''}</div>
          <div class="prob-nums">
            <strong class="prob-pct">${fmtPct(prob)}</strong>
            <span class="sub-cell">Fair ${esc(formatPrice(fairDec))} · Raw ${esc(formatPrice(rawQ))}</span>
          </div>
        </div>
      `;
    })
    .join('');

  let altHtml = '';
  if (alts.length > 0) {
    const altRows = alts
      .map((am) => {
        const aStats = computeMarketAnalytics(am, activeOnly, allBooks);
        if (!aStats?.fairProbs) return '';
        const aOuts = am.outcomes || [];
        if (aOuts.length < 2) return '';
        return `
          <tr>
            <td>${esc(aOuts[0].outcomeName)}</td>
            <td><strong>${fmtPct(aStats.fairProbs[String(aOuts[0].outcomeId)])}</strong></td>
            <td>${esc(aOuts[1].outcomeName)}</td>
            <td><strong>${fmtPct(aStats.fairProbs[String(aOuts[1].outcomeId)])}</strong></td>
          </tr>
        `;
      })
      .filter(Boolean)
      .join('');

    if (altRows) {
      altHtml = `
        <details class="alt-ladder">
          <summary>Alternate lines (${alts.length})</summary>
          <table class="alt-table">
            <tbody>${altRows}</tbody>
          </table>
        </details>
      `;
    }
  }

  return `
    <div class="prob-col">
      <div class="prob-col-head">
        <span>${esc(title)}</span>
        ${lineBadge}
      </div>
      ${splitBar}
      <div class="prob-rows">${rowsHtml}</div>
      <div class="prob-foot">
        Ref: <strong>${esc(stats.sharpBook)}</strong> · Vig removed: ${stats.sharpVigPct.toFixed(2)}%
      </div>
      ${altHtml}
    </div>
  `;
}

function renderProbabilitiesTab(games) {
  const container = document.getElementById('probs-list');
  const note = document.getElementById('probs-note');
  const activeOnly = activeOnlyToggle.checked;
  const allBooks = getAllActiveBooksInGames(dashboard?.games || []);
  const lr = dashboard?.lastRunStats;

  if (lr) {
    note.classList.remove('hidden');
    note.innerHTML = `Showing no-vig implied probabilities (<strong>${devigMethod === 'power' ? 'Power' : 'Proportional'}</strong> de-vig). Last sync used <strong>${esc(lr.creditsUsed)} req</strong> across <strong>${esc((dashboard.leagues || []).join(', ') || 'selected leagues')}</strong> (books: <code>${esc((lr.booksQueried || []).join(', ') || 'none')}</code>). Informational estimates only.`;
  } else {
    note.classList.add('hidden');
  }

  if (!games.length) {
    container.innerHTML = `<div class="table-wrap"><div class="empty">No upcoming games with odds yet. Run <strong>Actions → Update Edgeboard (Free Tier)</strong> (default cost: 1 req/run after initial setup).</div></div>`;
    return;
  }

  container.innerHTML = games
    .map((g) => {
      const ml = pickPrimaryAndAlts((g.markets || []).filter((m) => classifyMarketCategory(m) === 'moneyline'));
      const totals = pickPrimaryAndAlts((g.markets || []).filter((m) => classifyMarketCategory(m) === 'total'));
      const spreads = pickPrimaryAndAlts((g.markets || []).filter((m) => classifyMarketCategory(m) === 'spread'));

      return `
        <article class="game-card">
          <div class="game-header">
            <div class="game-title">
              <span class="${sportClass(g.sport)}">${esc(g.sport)}</span>
              <span>${esc(g.matchup)}</span>
            </div>
            <div class="game-meta">
              ${esc(formatTimeShort(g.startTime))} · ${esc(g.statusName || 'Pre-Game')}
            </div>
          </div>
          <div class="prob-grid">
            ${buildProbMarketColumn('Win Probability', ml.primary, [], activeOnly, allBooks, 'ml')}
            ${buildProbMarketColumn('Total (Higher / Lower)', totals.primary, totals.alts, activeOnly, allBooks, 'tot')}
            ${buildProbMarketColumn('Spread / Handicap', spreads.primary, spreads.alts, activeOnly, allBooks, 'spr')}
          </div>
        </article>
      `;
    })
    .join('');
}
function renderOddsBoard(games) {
  const container = document.getElementById('odds-list');
  const activeOnly = activeOnlyToggle.checked;
  const allBooks = getAllActiveBooksInGames(dashboard?.games || []);

  if (!games.length) {
    container.innerHTML = `<div class="table-wrap"><div class="empty">No pre-match games match your filters yet. Confirm <code>ODDSPAPI_API_KEY</code> is saved and run <strong>Actions → Update Edgeboard (Free Tier)</strong>.</div></div>`;
    return;
  }

  container.innerHTML = games
    .map((g) => {
      const marketsHtml = g.markets
        .map((m) => {
          const stats = computeMarketAnalytics(m, activeOnly, allBooks);
          if (!stats) return '';
          const outcomes = m.outcomes || [];

          const bookEntries = Object.entries(m.books || {})
            .filter(([, entry]) => {
              if (activeOnly && entry.bookmakerIsActive === false) return false;
              return !entry.suspended && Object.keys(entry.prices || {}).length > 0;
            })
            .sort(([a], [b]) => {
              const ia = a === stats.sharpBook ? -1 : SHARP_PRIORITY.indexOf(a);
              const ib = b === stats.sharpBook ? -1 : SHARP_PRIORITY.indexOf(b);
              if (ia !== -1 || ib !== -1) {
                return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
              }
              return a.localeCompare(b);
            });

          const headStats = [];
          if (stats.bestImpliedSum != null) {
            const holdPct = (stats.bestImpliedSum - 1) * 100;
            headStats.push(`Best Hold: ${holdPct >= 0 ? '+' : ''}${holdPct.toFixed(2)}%`);
          }
          if (stats.sharpVigPct != null && stats.sharpBook) {
            headStats.push(`${esc(stats.sharpBook)} Vig: ${stats.sharpVigPct.toFixed(2)}%`);
          }

          const rowsHtml = bookEntries
            .map(([slug, entry]) => {
              const safeHref = safeUrl(entry.fixturePath);
              const isSharp = slug === stats.sharpBook;
              const staleMark = entry.bookmakerIsActive === false ? '<span class="stale-dot" title="bookmakerIsActive: false (stale)"></span>' : '';
              const bookCell = safeHref
                ? `<a class="book-tag" href="${esc(safeHref)}" target="_blank" rel="noopener noreferrer">${staleMark}${esc(slug)}</a>`
                : `<span class="book-tag">${staleMark}${esc(slug)}</span>`;

              let latestTs = null;
              let maxLim = null;
              const outcomeCells = outcomes
                .map((o) => {
                  const oid = String(o.outcomeId);
                  const q = entry.prices?.[oid];
                  if (!q) return '<td class="muted">—</td>';
                  const isBest = stats.bestByOutcome[oid]?.book === slug && Math.abs(stats.bestByOutcome[oid].price - q.price) < 1e-6;
                  if (q.changedAt && (!latestTs || q.changedAt > latestTs)) latestTs = q.changedAt;
                  if (q.limit != null && (maxLim === null || q.limit > maxLim)) maxLim = q.limit;

                  const fairProb = stats.fairProbs?.[oid];
                  let edgeSub = '';
                  if (fairProb && !isSharp) {
                    const evPct = (fairProb * q.price - 1) * 100;
                    if (evPct > 0.25) edgeSub = `<span class="sub-cell positive">+${evPct.toFixed(1)}% EV</span>`;
                  } else if (fairProb && isSharp) {
                    edgeSub = `<span class="sub-cell">Fair ${(fairProb * 100).toFixed(1)}%</span>`;
                  }
                  return `<td class="${isBest ? 'best-cell' : ''}">${esc(formatPrice(q))}${edgeSub}</td>`;
                })
                .join('');

              return `
                <tr>
                  <td>${bookCell} ${isSharp ? '<span class="sharp-tag">Ref</span>' : ''}</td>
                  ${outcomeCells}
                  <td class="muted">${maxLim != null ? `$${esc(Math.round(maxLim).toLocaleString())}` : '—'}</td>
                  <td class="muted">${esc(formatTimeShort(latestTs || entry.changedAt))}</td>
                </tr>
              `;
            })
            .join('');

          const headerCells = outcomes
            .map((o) => `<th>${esc(o.outcomeName || o.outcomeId)}</th>`)
            .join('');

          return `
            <div class="market-block">
              <div class="market-head">
                <div>
                  <span class="market-name">${esc(m.marketName)}</span>
                  ${m.handicap ? `<span class="muted"> (${m.handicap > 0 ? '+' : ''}${esc(m.handicap)})</span>` : ''}
                  ${stats.arbRoiPct ? `<span class="arb-chip">ARB +${stats.arbRoiPct.toFixed(2)}%</span>` : ''}
                </div>
                <div class="market-stats">${headStats.join(' · ')}</div>
              </div>
              <div class="market-table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Bookmaker</th>
                      ${headerCells}
                      <th>Limit</th>
                      <th>Updated</th>
                    </tr>
                  </thead>
                  <tbody>${rowsHtml}</tbody>
                </table>
              </div>
            </div>
          `;
        })
        .join('');

      return `
        <article class="game-card">
          <div class="game-header">
            <div class="game-title">
              <span class="${sportClass(g.sport)}">${esc(g.sport)}</span>
              <span>${esc(g.matchup)}</span>
            </div>
            <div class="game-meta">
              ${esc(formatTimeShort(g.startTime))} · ${esc(g.statusName || 'Pre-Game')} · <code>${esc(g.fixtureId)}</code>
            </div>
          </div>
          ${marketsHtml}
        </article>
      `;
    })
    .join('');
}

function renderEdgeTab(arbs, evs) {
  const arbTbody = document.getElementById('arb-tbody');
  const evTbody = document.getElementById('ev-tbody');
  const stake = Math.max(1, Number(arbStakeInput.value) || 100);

  if (!arbs.length) {
    arbTbody.innerHTML = '<tr><td colspan="6" class="empty">No arbitrage opportunities (implied sum &lt; 100%) in this snapshot.</td></tr>';
  } else {
    arbTbody.innerHTML = arbs
      .map((a) => {
        const legsHtml = a.legs
          .map((l) => `<div><strong>${esc(l.outcomeName)}:</strong> ${esc(formatPrice(l))} <span class="muted">(${esc(l.book)})</span></div>`)
          .join('');
        const splitHtml = a.legs
          .map((l) => {
            const legStake = stake * ((1 / l.price) / a.impliedSum);
            return `<div>${esc(l.book)}: <strong>$${legStake.toFixed(2)}</strong></div>`;
          })
          .join('');
        return `
          <tr>
            <td><span class="${sportClass(a.game.sport)}">${esc(a.game.sport)}</span> <strong>${esc(a.game.matchup)}</strong></td>
            <td>${esc(a.market.marketName)}</td>
            <td>${legsHtml}</td>
            <td>${(a.impliedSum * 100).toFixed(2)}%</td>
            <td class="positive">+${a.roiPct.toFixed(2)}%</td>
            <td>${splitHtml}</td>
          </tr>
        `;
      })
      .join('');
  }

  if (!evs.length) {
    evTbody.innerHTML = '<tr><td colspan="9" class="empty">No +EV edges meet your Min Edge % threshold against the selected sharp reference book.</td></tr>';
  } else {
    evTbody.innerHTML = evs
      .slice(0, 150)
      .map((e) => {
        const href = safeUrl(e.fixturePath);
        const bookTag = href
          ? `<a class="book-tag" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(e.book)}</a>`
          : `<span class="book-tag">${esc(e.book)}</span>`;
        const fairDec = 1 / e.fairProb;
        return `
          <tr>
            <td><span class="${sportClass(e.game.sport)}">${esc(e.game.sport)}</span> <strong>${esc(e.game.matchup)}</strong></td>
            <td>${esc(e.market.marketName)}</td>
            <td>${esc(e.outcomeName)}</td>
            <td>${bookTag}</td>
            <td><strong>${esc(formatPrice(e.quote))}</strong></td>
            <td>${esc(formatPrice(fairDec))}<span class="sub-cell">${(e.fairProb * 100).toFixed(1)}% · ${esc(e.sharpBook)}</span></td>
            <td class="${e.edgePct >= 0 ? 'positive' : 'negative'}">${e.edgePct >= 0 ? '+' : ''}${e.edgePct.toFixed(2)}%</td>
            <td class="${e.evPct >= 0 ? 'positive' : 'negative'}">${e.evPct >= 0 ? '+' : ''}${e.evPct.toFixed(2)}%</td>
            <td class="muted">${e.quote.limit != null ? `$${Math.round(e.quote.limit).toLocaleString()}` : '—'}</td>
          </tr>
        `;
      })
      .join('');
  }
}

function populateHistorySelectors() {
  const hist = dashboard?.historical || [];
  if (!hist.length) {
    historyFixtureSelect.innerHTML = '<option value="">None loaded</option>';
    historyOutcomeSelect.innerHTML = '<option value="">—</option>';
    return;
  }
  const prevFx = historyFixtureSelect.value;
  historyFixtureSelect.innerHTML = hist
    .map((h) => `<option value="${esc(h.fixtureId)}">[${esc(h.sport)}] ${esc(h.matchup)} (${esc(formatTimeShort(h.startTime))})</option>`)
    .join('');
  if (hist.some((h) => h.fixtureId === prevFx)) {
    historyFixtureSelect.value = prevFx;
  }
  populateHistoryOutcomes();
}

function populateHistoryOutcomes() {
  const hist = dashboard?.historical || [];
  const item = hist.find((h) => h.fixtureId === historyFixtureSelect.value) || hist[0];
  if (!item) return;
  const outcomes = item.outcomes || [];
  const prevOut = historyOutcomeSelect.value;
  historyOutcomeSelect.innerHTML = outcomes
    .map((o) => `<option value="${esc(o.outcomeId)}">${esc(o.marketName)} — ${esc(o.outcomeName)}</option>`)
    .join('');
  if (outcomes.some((o) => String(o.outcomeId) === prevOut)) {
    historyOutcomeSelect.value = prevOut;
  }
}

function renderHistoryTab() {
  const hist = dashboard?.historical || [];
  if (!hist.length) {
    historyScoreBar.classList.add('hidden');
    chartTitle.textContent = 'Moneyline Price History';
    chartSubtitle.textContent = 'No settled historical fixtures loaded yet.';
    chartLegend.innerHTML = '';
    chartContainer.innerHTML = '<div class="empty">Run <strong>Actions → Update Edgeboard (Free Tier)</strong> to pull settled fixture history for free (0 monthly quota).</div>';
    historyTbody.innerHTML = '<tr><td colspan="7" class="empty">No historical summary available.</td></tr>';
    return;
  }

  const item = hist.find((h) => h.fixtureId === historyFixtureSelect.value) || hist[0];
  const outcome = (item.outcomes || []).find((o) => String(o.outcomeId) === historyOutcomeSelect.value) || item.outcomes?.[0];

  if (item.scoreSummary) {
    historyScoreBar.classList.remove('hidden');
    historyScoreBar.innerHTML = `<strong>Final Score:</strong> ${esc(item.scoreSummary)}`;
  } else {
    historyScoreBar.classList.add('hidden');
  }

  if (!outcome || !outcome.series || !Object.keys(outcome.series).length) {
    chartTitle.textContent = `${item.matchup}`;
    chartSubtitle.textContent = 'No price ticks recorded for this outcome.';
    chartLegend.innerHTML = '';
    chartContainer.innerHTML = '<div class="empty">No recorded ticks for the selected books on this game.</div>';
    historyTbody.innerHTML = '<tr><td colspan="7" class="empty">No data.</td></tr>';
    return;
  }

  chartTitle.textContent = `${item.matchup} — ${outcome.outcomeName}`;
  chartSubtitle.textContent = `${outcome.marketName} · Scheduled start: ${formatTimeShort(item.startTime)} (vertical dashed line)`;

  const books = Object.keys(outcome.series);
  chartLegend.innerHTML = books
    .map((b, i) => `<span class="legend-item"><span class="legend-swatch" style="background:${CHART_COLORS[i % CHART_COLORS.length]}"></span>${esc(b)}</span>`)
    .join('');

  // Render Opening vs Closing Summary Table
  const startMs = item.startTime ? new Date(item.startTime).getTime() : null;
  historyTbody.innerHTML = books
    .map((b, i) => {
      const ticks = (outcome.series[b] || []).filter((t) => Number.isFinite(t.price) && t.price > 1);
      if (!ticks.length) return '';
      const open = ticks[0];
      let closeScheduled = null;
      if (startMs) {
        for (const t of ticks) {
          if (new Date(t.t).getTime() <= startMs) closeScheduled = t;
        }
      }
      const closeActual = ticks[ticks.length - 1];
      const refClose = closeScheduled || closeActual;
      const moveDelta = refClose.price - open.price;
      const moveClass = moveDelta > 0.001 ? 'positive' : moveDelta < -0.001 ? 'negative' : 'muted';
      const impliedPct = (1 / refClose.price) * 100;

      return `
        <tr>
          <td><span class="legend-swatch" style="display:inline-block;vertical-align:middle;margin-right:6px;background:${CHART_COLORS[i % CHART_COLORS.length]}"></span><strong>${esc(b)}</strong></td>
          <td>${ticks.length}</td>
          <td>${esc(formatPrice(open.price))}<span class="sub-cell">${esc(formatTimeShort(open.t))}</span></td>
          <td>${closeScheduled ? `${esc(formatPrice(closeScheduled.price))}<span class="sub-cell">${esc(formatTimeShort(closeScheduled.t))}</span>` : '<span class="muted">No pre-start tick</span>'}</td>
          <td>${esc(formatPrice(closeActual.price))}<span class="sub-cell">${esc(formatTimeShort(closeActual.t))}</span></td>
          <td class="${moveClass}">${moveDelta >= 0 ? '+' : ''}${moveDelta.toFixed(3)} dec</td>
          <td>${impliedPct.toFixed(1)}%</td>
        </tr>
      `;
    })
    .join('');

  drawSvgLineChart(outcome.series, startMs);
}

function drawSvgLineChart(seriesByBook, startMs) {
  const allPts = [];
  for (const [book, ticks] of Object.entries(seriesByBook)) {
    for (const pt of ticks) {
      const ms = new Date(pt.t).getTime();
      if (Number.isFinite(ms) && Number.isFinite(pt.price) && pt.price > 1) {
        allPts.push({ book, ms, price: pt.price, limit: pt.limit, iso: pt.t });
      }
    }
  }
  if (allPts.length < 2) {
    chartContainer.innerHTML = '<div class="empty">Not enough ticks to plot a line chart.</div>';
    return;
  }

  const W = 820;
  const H = 290;
  const PAD = { t: 18, r: 22, b: 36, l: 58 };
  const plotW = W - PAD.l - PAD.r;
  const plotH = H - PAD.t - PAD.b;

  const minMs = Math.min(...allPts.map((p) => p.ms));
  const maxMs = Math.max(...allPts.map((p) => p.ms));
  const msSpan = Math.max(1, maxMs - minMs);

  let minP = Math.min(...allPts.map((p) => p.price));
  let maxP = Math.max(...allPts.map((p) => p.price));
  const padP = Math.max(0.05, (maxP - minP) * 0.12);
  minP = Math.max(1.01, minP - padP);
  maxP = maxP + padP;
  const pSpan = Math.max(0.01, maxP - minP);

  const xOf = (ms) => PAD.l + ((ms - minMs) / msSpan) * plotW;
  const yOf = (p) => PAD.t + (1 - (p - minP) / pSpan) * plotH;

  // Horizontal grid + Y labels
  const gridLines = [];
  for (let i = 0; i <= 4; i++) {
    const pVal = minP + (pSpan * i) / 4;
    const y = yOf(pVal);
    gridLines.push(
      `<line x1="${PAD.l}" y1="${y.toFixed(1)}" x2="${W - PAD.r}" y2="${y.toFixed(1)}" stroke="#263142" stroke-dasharray="3 3" />`,
      `<text x="${PAD.l - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#9ca3af" font-size="11">${esc(formatPrice(pVal))}</text>`
    );
  }

  // X ticks (start, mid, end)
  const xTicks = [minMs, minMs + msSpan / 2, maxMs].map((ms, idx) => {
    const x = xOf(ms);
    const anchor = idx === 0 ? 'start' : idx === 2 ? 'end' : 'middle';
    const label = new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: 'numeric' });
    return `<text x="${x.toFixed(1)}" y="${H - 10}" text-anchor="${anchor}" fill="#9ca3af" font-size="10.5">${esc(label)}</text>`;
  });

  // Scheduled start vertical line
  let startLine = '';
  if (startMs && startMs >= minMs && startMs <= maxMs) {
    const sx = xOf(startMs);
    startLine = `
      <line x1="${sx.toFixed(1)}" y1="${PAD.t}" x2="${sx.toFixed(1)}" y2="${H - PAD.b}" stroke="#f59e0b" stroke-width="1.5" stroke-dasharray="5 4" />
      <text x="${(sx + 4).toFixed(1)}" y="${PAD.t + 12}" fill="#fbbf24" font-size="10">Tip/Kickoff</text>
    `;
  }

  const books = Object.keys(seriesByBook);
  const paths = [];
  const dots = [];
  books.forEach((b, i) => {
    const color = CHART_COLORS[i % CHART_COLORS.length];
    const ticks = (seriesByBook[b] || [])
      .map((t) => ({ ...t, ms: new Date(t.t).getTime() }))
      .filter((t) => Number.isFinite(t.ms) && Number.isFinite(t.price) && t.price > 1)
      .sort((a, b2) => a.ms - b2.ms);
    if (!ticks.length) return;

    // Step line accurately represents sportsbook odds staying constant until next price change
    const dParts = [`M ${xOf(ticks[0].ms).toFixed(1)} ${yOf(ticks[0].price).toFixed(1)}`];
    for (let k = 1; k < ticks.length; k++) {
      const prevY = yOf(ticks[k - 1].price).toFixed(1);
      const curX = xOf(ticks[k].ms).toFixed(1);
      const curY = yOf(ticks[k].price).toFixed(1);
      dParts.push(`L ${curX} ${prevY} L ${curX} ${curY}`);
    }
    paths.push(`<path d="${dParts.join(' ')}" fill="none" stroke="${color}" stroke-width="2" />`);

    // Downsample hover dots to keep DOM light if a book has hundreds of ticks
    const step = Math.max(1, Math.ceil(ticks.length / 40));
    for (let k = 0; k < ticks.length; k += step) {
      const t = ticks[k];
      dots.push(
        `<circle class="chart-dot" cx="${xOf(t.ms).toFixed(1)}" cy="${yOf(t.price).toFixed(1)}" r="3.5" fill="${color}" stroke="#0b0f19" stroke-width="1" data-book="${esc(b)}" data-price="${t.price}" data-time="${esc(t.t)}" data-limit="${t.limit ?? ''}" />`
      );
    }
  });

  chartContainer.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" class="chart-svg" role="img" aria-label="Historical odds movement chart">
      ${gridLines.join('')}
      ${startLine}
      ${paths.join('')}
      ${dots.join('')}
      ${xTicks.join('')}
    </svg>
  `;

  chartContainer.querySelectorAll('.chart-dot').forEach((dot) => {
    dot.addEventListener('mouseenter', (ev) => {
      const d = ev.target.dataset;
      const limText = d.limit ? `<br>Limit: $${Math.round(Number(d.limit)).toLocaleString()}` : '';
      chartTooltip.innerHTML = `<strong>${esc(d.book)}</strong>: ${esc(formatPrice(Number(d.price)))}<br>${esc(formatTimeShort(d.time))}${limText}`;
      chartTooltip.classList.remove('hidden');
      const rect = chartContainer.getBoundingClientRect();
      chartTooltip.style.left = `${Math.min(rect.width - 170, Math.max(8, ev.clientX - rect.left + 12))}px`;
      chartTooltip.style.top = `${Math.max(8, ev.clientY - rect.top - 10)}px`;
    });
    dot.addEventListener('mouseleave', () => chartTooltip.classList.add('hidden'));
  });
}

function renderPropsTab() {
  const props = dashboard?.props || [];
  const acct = dashboard?.account;
  const notice = document.getElementById('props-notice');
  const tbody = document.getElementById('props-tbody');
  const ppCount = acct?.playerPropBookCount ?? 0;

  if (!props.length) {
    notice.innerHTML = ppCount > 0
      ? `Your plan includes <strong>${ppCount}</strong> bookmaker(s) with player props enabled, but 0 active props were open on the games fetched in this run.`
      : `<strong>Free-tier note:</strong> <code>GET /v4/account</code> reports <strong>${ppCount}</strong> bookmakers with <code>has_player_props: true</code> on this key. Use the <strong>Odds Comparison</strong>, <strong>+EV &amp; Arb</strong>, and <strong>Historical CLV</strong> tabs for full free-tier functionality (pre-match lines, sharp de-vig, arbitrage, and settled price history).`;
    tbody.innerHTML = '<tr><td colspan="10" class="empty">No player props in this snapshot.</td></tr>';
    return;
  }

  notice.innerHTML = `Showing <strong>${props.length}</strong> live player props returned by your plan. Hit rates populate from <code>data/game-logs.json</code> when present.`;
  const q = searchInput.value.trim().toLowerCase();
  const sport = sportFilter.value;
  const filtered = props.filter((p) => {
    if (sport !== 'all' && p.sport !== sport) return false;
    if (q) {
      const hay = `${p.playerName} ${p.matchup || ''} ${p.marketLabel || ''} ${p.bookmaker || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const rateCell = (r) => {
    if (!r || r.pct == null) return '<td><span class="hr-badge hr-none">—</span></td>';
    const cls = r.pct >= 70 ? 'hr-high' : r.pct >= 50 ? 'hr-mid' : 'hr-low';
    return `<td><span class="hr-badge ${cls}">${esc(r.hits)}/${esc(r.total)} (${esc(r.pct)}%)</span></td>`;
  };

  tbody.innerHTML = filtered
    .slice(0, 250)
    .map((p) => {
      const hr = p.hitRates || {};
      return `
        <tr>
          <td><strong>${esc(p.playerName)}</strong><span class="sub-cell">${esc(p.sport)} · ${esc(p.matchup || '')}</span></td>
          <td><span class="book-tag">${esc(p.bookmaker)}</span></td>
          <td>${esc(p.marketLabel)}</td>
          <td>${p.side === 'under' ? 'U ' : p.side === 'over' ? 'O ' : ''}${esc(p.line ?? p.outcomeLabel ?? '—')}</td>
          <td><strong>${esc(formatPrice(p))}</strong></td>
          ${rateCell(hr.L5)}${rateCell(hr.L10)}${rateCell(hr.L15)}${rateCell(hr.H2H)}${rateCell(hr.season)}
        </tr>
      `;
    })
    .join('');
}

function renderAccountTab() {
  const acct = dashboard?.account;
  const grid = document.getElementById('account-details');
  const tbody = document.getElementById('books-tbody');

  if (!acct) {
    grid.innerHTML = '<div class="acct-card"><h4>Account</h4><div class="acct-val">Not loaded yet</div></div>';
    tbody.innerHTML = '<tr><td colspan="4" class="empty">Run Actions → Update Edgeboard (Free Tier) to inspect your plan via /v4/account.</td></tr>';
    return;
  }

  grid.innerHTML = `
    <div class="acct-card"><h4>Subscription Status</h4><div class="acct-val">${acct.isActive ? 'Active' : 'Inactive'}</div></div>
    <div class="acct-card"><h4>Quota Used</h4><div class="acct-val">${acct.requestCount ?? 0} / ${acct.requestLimit ?? '—'}</div></div>
    <div class="acct-card"><h4>Books w/ Pre-Match</h4><div class="acct-val">${acct.bookmakers?.length ?? 0}</div></div>
    <div class="acct-card"><h4>Books w/ Live Odds</h4><div class="acct-val">${acct.liveOddsBookCount ?? 0}</div></div>
    <div class="acct-card"><h4>Books w/ Player Props</h4><div class="acct-val">${acct.playerPropBookCount ?? 0}</div></div>
    <div class="acct-card"><h4>Included Sport IDs</h4><div class="acct-val" style="font-size:0.9rem">${esc((acct.sportIds || []).join(', ') || 'All')}</div></div>
    ${dashboard?.lastRunStats ? `<div class="acct-card"><h4>Last Run Cost</h4><div class="acct-val">${esc(dashboard.lastRunStats.creditsUsed)} req (${esc(dashboard.lastRunStats.mode)})</div><div class="kpi-sub">Books: ${esc((dashboard.lastRunStats.booksQueried || []).join(', ') || 'none')} · Cached: ${esc((dashboard.lastRunStats.cacheHits || []).join(', ') || 'none')}</div></div>` : ''}
  `;

  const bq = bookSearchInput.value.trim().toLowerCase();
  const cap = bookCapFilter.value;
  const books = (acct.bookmakers || []).filter((b) => {
    if (bq && !b.slug.toLowerCase().includes(bq)) return false;
    if (cap === 'prematch' && (b.hasLiveOdds || b.hasPlayerProps)) return false;
    if (cap === 'live' && !b.hasLiveOdds) return false;
    if (cap === 'props' && !b.hasPlayerProps) return false;
    return true;
  });

  if (!books.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty">No bookmakers match your filter.</td></tr>';
    return;
  }

  tbody.innerHTML = books
    .map((b) => `
      <tr>
        <td><strong>${esc(b.slug)}</strong></td>
        <td><span class="pill pill-yes">Included</span></td>
        <td><span class="pill ${b.hasLiveOdds ? 'pill-yes' : 'pill-no'}">${b.hasLiveOdds ? 'Yes' : 'No'}</span></td>
        <td><span class="pill ${b.hasPlayerProps ? 'pill-yes' : 'pill-no'}">${b.hasPlayerProps ? 'Yes' : 'No'}</span></td>
      </tr>
    `)
    .join('');
}

function populateTopSelectors() {
  const games = dashboard?.games || [];
  const sports = [...new Set(games.map((g) => g.sport).filter(Boolean))];
  const prevSport = sportFilter.value;
  sportFilter.innerHTML =
    '<option value="all">All Leagues</option>' +
    sports.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
  if (sports.includes(prevSport)) sportFilter.value = prevSport;

  const books = getAllActiveBooksInGames(games);
  const prevSharp = sharpSelect.value;
  sharpSelect.innerHTML =
    '<option value="auto">Sharp Ref: Auto</option>' +
    books.map((b) => `<option value="${esc(b)}">Ref: ${esc(b)}</option>`).join('');
  if (books.includes(prevSharp)) sharpSelect.value = prevSharp;
  selectedSharpBook = sharpSelect.value;
}

function setBanner(html, isError = false) {
  if (!html) {
    diagnosticBanner.classList.add('hidden');
    diagnosticBanner.innerHTML = '';
    return;
  }
  diagnosticBanner.className = isError ? 'diagnostic is-error' : 'diagnostic';
  diagnosticBanner.innerHTML = html;
}

function switchTab(tab) {
  activeTab = tab;
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.panel').forEach((panel) => {
    panel.classList.toggle('hidden', panel.id !== `panel-${tab}`);
  });
  filterBar.classList.toggle('hidden', tab === 'history' || tab === 'account');
  renderAll();
}

function renderAll() {
  const filteredGames = getFilteredGames();
  const { arbs, evs } = computeAllEdgesAndArbs(filteredGames);
  renderKpis(filteredGames, arbs, evs);

  if (activeTab === 'odds') {
    renderOddsBoard(filteredGames);
    viewSummary.textContent = `${filteredGames.length} upcoming game${filteredGames.length === 1 ? '' : 's'} with side-by-side odds`;
  } else if (activeTab === 'edge') {
    renderEdgeTab(arbs, evs);
    viewSummary.textContent = `${arbs.length} arb alert${arbs.length === 1 ? '' : 's'} · ${evs.length} +EV line${evs.length === 1 ? '' : 's'}`;
  } else if (activeTab === 'history') {
    renderHistoryTab();
    viewSummary.textContent = `${(dashboard?.historical || []).length} settled game${(dashboard?.historical || []).length === 1 ? '' : 's'} loaded (0 quota used)`;
  } else if (activeTab === 'props') {
    renderPropsTab();
    viewSummary.textContent = `${(dashboard?.props || []).length} player props available on plan`;
  } else if (activeTab === 'account') {
    renderAccountTab();
    viewSummary.textContent = `${dashboard?.account?.bookmakers?.length ?? 0} bookmakers configured on your key`;
  }
}

async function loadData() {
  try {
    let res = await fetch(`${DATA_URL}?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) {
      // Friendly fallback if repo hasn't run the new workflow yet
      const legacy = await fetch(`${LEGACY_URL}?t=${Date.now()}`, { cache: 'no-store' });
      if (legacy.ok) {
        throw new Error('data/dashboard.json not generated yet — run Actions → Update Edgeboard (Free Tier).');
      }
      throw new Error(`data/dashboard.json returned HTTP ${res.status}. Run Actions → Update Edgeboard (Free Tier).`);
    }
    dashboard = await res.json();

    lastUpdatedEl.textContent = dashboard.lastUpdated
      ? `Last updated: ${new Date(dashboard.lastUpdated).toLocaleString()}`
      : 'Last updated: —';

    if (dashboard.status === 'error') {
      statusBadge.textContent = 'API ERROR';
      statusBadge.className = 'status-badge status-error';
      setBanner(`<strong>OddsPapi error:</strong> ${esc(dashboard.error || 'Check GitHub Actions log.')}`, true);
    } else if (dashboard.status === 'quota_exceeded') {
      statusBadge.textContent = 'QUOTA REACHED';
      statusBadge.className = 'status-badge status-warn';
      setBanner(`<strong>Monthly free quota reached.</strong> <code>/v4/account</code> and settled <code>/v4/historical-odds</code> still work for free; live pre-match odds resume on <strong>${esc(formatUtcReset())}</strong>.`, false);
    } else if ((dashboard.games || []).length > 0 || (dashboard.historical || []).length > 0) {
      statusBadge.textContent = dashboard.lastRunStats?.mode === 'history_only' ? 'HISTORY (0 REQ)' : 'ULTRA-SAVER';
      statusBadge.className = 'status-badge status-live';
      if (dashboard.warnings?.length) {
        setBanner(`<strong>Loaded with notes:</strong> ${esc(dashboard.warnings.join(' · '))}`, false);
      } else {
        setBanner('', false);
      }
    } else {
      statusBadge.textContent = 'NO GAMES YET';
      statusBadge.className = 'status-badge status-warn';
      setBanner(`<strong>Connected to OddsPapi</strong>, but 0 upcoming games returned. ${esc((dashboard.warnings || []).join(' · '))}`, false);
    }
  } catch (err) {
    dashboard = { status: 'missing', games: [], historical: [], props: [], account: null, warnings: [err.message] };
    statusBadge.textContent = 'SETUP NEEDED';
    statusBadge.className = 'status-badge status-warn';
    lastUpdatedEl.textContent = 'Waiting for first workflow run';
    setBanner(`<strong>Setup step remaining:</strong> ${esc(err.message)}`, false);
  }

  populateTopSelectors();
  populateHistorySelectors();
  renderAll();
}

// Event wiring
document.querySelectorAll('.tab-btn').forEach((btn) =>
  btn.addEventListener('click', () => switchTab(btn.dataset.tab))
);

document.querySelectorAll('.toggle-btn').forEach((btn) => {
  if (btn.dataset.format === oddsFormat) btn.classList.add('active');
  else btn.classList.remove('active');
  btn.addEventListener('click', () => {
    oddsFormat = btn.dataset.format;
    localStorage.setItem('edgeboard_odds_fmt', oddsFormat);
    document.querySelectorAll('.toggle-btn').forEach((b) => b.classList.toggle('active', b === btn));
    renderAll();
  });
});

[searchInput, sportFilter, marketFilter, activeOnlyToggle, minEdgeInput, arbStakeInput].forEach((el) =>
  el.addEventListener('input', renderAll)
);
sharpSelect.addEventListener('input', () => {
  selectedSharpBook = sharpSelect.value;
  renderAll();
});
historyFixtureSelect.addEventListener('change', () => {
  populateHistoryOutcomes();
  renderHistoryTab();
});
historyOutcomeSelect.addEventListener('change', renderHistoryTab);
[bookSearchInput, bookCapFilter].forEach((el) => el.addEventListener('input', renderAccountTab));
refreshBtn.addEventListener('click', loadData);

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').then((reg) => reg.update()).catch(() => {});
  });
}

loadData();
