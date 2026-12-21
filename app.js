const DATA_URL = './data/props.json';

let allProps = [];

const tbody = document.getElementById('props-tbody');
const statusBadge = document.getElementById('status-badge');
const propCountEl = document.getElementById('prop-count');
const lastUpdatedEl = document.getElementById('last-updated');
const diagnosticBanner = document.getElementById('diagnostic-banner');
const searchInput = document.getElementById('search-input');
const sportFilter = document.getElementById('sport-filter');
const bookmakerFilter = document.getElementById('bookmaker-filter');
const sideFilter = document.getElementById('side-filter');
const minL5Filter = document.getElementById('min-l5-filter');
const refreshBtn = document.getElementById('refresh-btn');

const DEMO_PROPS = [
  {
    sport: 'NBA',
    matchup: 'Sample Away @ Sample Home',
    playerName: 'Sample NBA Player (Demo)',
    bookmaker: 'fanduel',
    marketLabel: 'Points',
    outcomeLabel: 'Over',
    side: 'over',
    line: 24.5,
    price: 1.91,
    priceAmerican: '-110',
    hitRates: {
      L5: { hits: 4, total: 5, pct: 80 },
      L10: { hits: 7, total: 10, pct: 70 },
      L15: { hits: 10, total: 15, pct: 67 },
      H2H: { hits: 2, total: 3, pct: 67 },
      season: { hits: 18, total: 26, pct: 69 },
    },
  },
  {
    sport: 'NFL',
    matchup: 'Sample Away @ Sample Home',
    playerName: 'Sample NFL Player (Demo)',
    bookmaker: 'caesars',
    marketLabel: 'Passing Yards',
    outcomeLabel: 'Under',
    side: 'under',
    line: 249.5,
    price: 1.87,
    priceAmerican: '-115',
    hitRates: {
      L5: { hits: 2, total: 5, pct: 40 },
      L10: { hits: 5, total: 10, pct: 50 },
      L15: { hits: 8, total: 15, pct: 53 },
      H2H: { hits: 1, total: 2, pct: 50 },
      season: { hits: 8, total: 14, pct: 57 },
    },
  },
];

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function decimalToAmerican(dec) {
  const num = Number(dec);
  if (!Number.isFinite(num) || num <= 1) return null;
  if (num >= 2) return `+${Math.round((num - 1) * 100)}`;
  return `${Math.round(-100 / (num - 1))}`;
}

function formatOddsCell(prop) {
  const dec = Number(prop.price);
  const am = prop.priceAmerican || (Number.isFinite(dec) ? decimalToAmerican(dec) : null);
  const decText = Number.isFinite(dec) ? dec.toFixed(2) : null;

  if (!am && !decText) return '<td>—</td>';
  if (am && decText) return `<td><strong>${esc(am)}</strong><span class="odds-sub">${esc(decText)}</span></td>`;
  return `<td>${esc(am || decText)}</td>`;
}

function formatLineCell(prop) {
  const sideText =
    prop.side === 'under' ? 'U' : prop.side === 'over' ? 'O' : '';
  if (prop.line !== null && prop.line !== undefined && prop.line !== '') {
    return `${sideText ? sideText + ' ' : ''}${esc(prop.line)}`;
  }
  return esc(prop.outcomeLabel || '—');
}

function formatRateCell(rate) {
  if (!rate || rate.pct === null || rate.pct === undefined) {
    return '<td><span class="hr-badge hr-none">—</span></td>';
  }
  const cls = rate.pct >= 70 ? 'hr-high' : rate.pct >= 50 ? 'hr-mid' : 'hr-low';
  return `<td><span class="hr-badge ${cls}">${esc(rate.hits)}/${esc(rate.total)} (${esc(rate.pct)}%)</span></td>`;
}

function showDiagnostic(message, isError = false) {
  if (!message) {
    diagnosticBanner.classList.add('hidden');
    diagnosticBanner.textContent = '';
    return;
  }
  diagnosticBanner.textContent = message;
  diagnosticBanner.className = isError ? 'diagnostic is-error' : 'diagnostic';
}

function populateBookmakerDropdown(props) {
  const books = [...new Set(props.map((p) => p.bookmaker).filter(Boolean))].sort();
  const current = bookmakerFilter.value;
  bookmakerFilter.innerHTML =
    '<option value="all">All Sportsbooks</option>' +
    books.map((b) => `<option value="${esc(b)}">${esc(b)}</option>`).join('');
  if (books.includes(current)) bookmakerFilter.value = current;
}

function renderProps() {
  const q = searchInput.value.trim().toLowerCase();
  const sport = sportFilter.value;
  const book = bookmakerFilter.value;
  const side = sideFilter.value;
  const minL5 = Number(minL5Filter.value || 0);

  const filtered = allProps.filter((p) => {
    if (sport !== 'all' && p.sport !== sport) return false;
    if (book !== 'all' && p.bookmaker !== book) return false;
    if (side !== 'all' && p.side !== side) return false;
    const l5Pct = p.hitRates?.L5?.pct ?? -1;
    if (minL5 > 0 && l5Pct < minL5) return false;
    if (q) {
      const hay = `${p.playerName} ${p.matchup || ''} ${p.marketLabel || ''} ${p.bookmaker || ''} ${p.sport || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  propCountEl.textContent = `${filtered.length} prop${filtered.length === 1 ? '' : 's'}`;

  if (!filtered.length) {
    tbody.innerHTML = '<tr><td colspan="10" class="empty">No matching props found.</td></tr>';
    return;
  }

  tbody.innerHTML = filtered
    .map((p) => {
      const hr = p.hitRates || {};
      const sportClass = p.sport === 'NFL' ? 'sport-pill nfl' : 'sport-pill';
      return `
        <tr>
          <td>
            <strong>${esc(p.playerName)}</strong>
            <div class="player-meta">
              ${p.sport ? `<span class="${sportClass}">${esc(p.sport)}</span>` : ''}
              ${p.matchup ? `<span>${esc(p.matchup)}</span>` : ''}
            </div>
          </td>
          <td><span class="book-tag">${esc(p.bookmaker || '—')}</span></td>
          <td>${esc(p.marketLabel || p.marketId || '—')}</td>
          <td>${formatLineCell(p)}</td>
          ${formatOddsCell(p)}
          ${formatRateCell(hr.L5)}
          ${formatRateCell(hr.L10)}
          ${formatRateCell(hr.L15)}
          ${formatRateCell(hr.H2H)}
          ${formatRateCell(hr.season)}
        </tr>
      `;
    })
    .join('');
}

function summarizeDebug(debug) {
  if (!debug || !debug.leagues) return '';
  const parts = Object.entries(debug.leagues).map(([league, info]) => {
    if (info.error) return `${league}: ${info.error}`;
    return `${league}: ${info.foundFixtures ?? 0} games / ${info.props ?? 0} props`;
  });
  return ` [${parts.join(' · ')}]`;
}

async function loadProps() {
  try {
    const res = await fetch(`${DATA_URL}?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`data/props.json returned HTTP ${res.status}`);
    const payload = await res.json();

    if (payload.status === 'live' && Array.isArray(payload.props) && payload.props.length > 0) {
      allProps = payload.props;
      statusBadge.textContent = 'LIVE (ODDSPAPI)';
      statusBadge.className = 'status-badge status-live';
      lastUpdatedEl.textContent = `Last updated: ${new Date(payload.lastUpdated).toLocaleString()}`;
      showDiagnostic('');
    } else if (payload.status === 'error') {
      allProps = DEMO_PROPS;
      statusBadge.textContent = 'API ERROR';
      statusBadge.className = 'status-badge status-error';
      lastUpdatedEl.textContent = payload.lastUpdated
        ? `Last attempt: ${new Date(payload.lastUpdated).toLocaleString()}`
        : 'API error';
      showDiagnostic(
        `OddsPapi workflow failed — showing demo preview. ${payload.error || ''}${summarizeDebug(payload.debug)}`,
        true
      );
    } else {
      allProps = DEMO_PROPS;
      statusBadge.textContent = 'NO LIVE PROPS';
      statusBadge.className = 'status-badge status-demo';
      lastUpdatedEl.textContent = payload.lastUpdated
        ? `Last checked: ${new Date(payload.lastUpdated).toLocaleString()}`
        : 'Waiting for first workflow run';
      showDiagnostic(
        `No active player props returned yet — showing demo preview.${summarizeDebug(payload.debug)} Run Actions → Update Edgeboard Props to refresh.`,
        false
      );
    }
  } catch (err) {
    allProps = DEMO_PROPS;
    statusBadge.textContent = 'DEMO DATA';
    statusBadge.className = 'status-badge status-demo';
    lastUpdatedEl.textContent = 'data/props.json not generated yet';
    showDiagnostic(
      `Showing demo preview (${err.message}). Run Actions → Update Edgeboard Props on GitHub to generate data/props.json.`,
      false
    );
  }

  populateBookmakerDropdown(allProps);
  renderProps();
}

[searchInput, sportFilter, bookmakerFilter, sideFilter, minL5Filter].forEach((el) =>
  el.addEventListener('input', renderProps)
);
refreshBtn.addEventListener('click', loadProps);

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

loadProps();
