const sportFilter = document.getElementById('sport-filter');

let allProps = [];

const tbody = document.getElementById('props-tbody');
const statusBadge = document.getElementById('status-badge');
const propCountEl = document.getElementById('prop-count');
const lastUpdatedEl = document.getElementById('last-updated');
const searchInput = document.getElementById('search-input');
const bookmakerFilter = document.getElementById('bookmaker-filter');
const sideFilter = document.getElementById('side-filter');
const minL5Filter = document.getElementById('min-l5-filter');
const refreshBtn = document.getElementById('refresh-btn');

const DEMO_PROPS = [
  {
    playerName: 'Sample Player A (Demo)',
    bookmaker: 'fanduel',
    marketLabel: 'Points',
    side: 'over',
    line: 24.5,
    price: 1.91,
    hitRates: {
      L5: { hits: 4, total: 5, pct: 80 },
      L10: { hits: 7, total: 10, pct: 70 },
      L15: { hits: 10, total: 15, pct: 67 },
      H2H: { hits: 2, total: 3, pct: 67 },
      season: { hits: 18, total: 26, pct: 69 },
    },
  },
  {
    playerName: 'Sample Player B (Demo)',
    bookmaker: 'caesars',
    marketLabel: 'Assists',
    side: 'under',
    line: 6.5,
    price: 1.87,
    hitRates: {
      L5: { hits: 2, total: 5, pct: 40 },
      L10: { hits: 5, total: 10, pct: 50 },
      L15: { hits: 8, total: 15, pct: 53 },
      H2H: { hits: 1, total: 2, pct: 50 },
      season: { hits: 13, total: 25, pct: 52 },
    },
  },
];

function formatRateCell(rate) {
  if (!rate || rate.pct === null || rate.pct === undefined) {
    return `<td><span class="hr-badge hr-none">—</span></td>`;
  }
  const cls = rate.pct >= 70 ? 'hr-high' : rate.pct >= 50 ? 'hr-mid' : 'hr-low';
  return `<td><span class="hr-badge ${cls}">${rate.hits}/${rate.total} (${rate.pct}%)</span></td>`;
}

function populateBookmakerDropdown(props) {
  const books = [...new Set(props.map((p) => p.bookmaker).filter(Boolean))].sort();
  const current = bookmakerFilter.value;
  bookmakerFilter.innerHTML =
    '<option value="all">All Sportsbooks</option>' +
    books.map((b) => `<option value="${b}">${b}</option>`).join('');
  if (books.includes(current)) bookmakerFilter.value = current;
}

function renderProps() {
  if (sportFilter.value !== 'all' && p.sport !== sportFilter.value) return false;
  const q = searchInput.value.trim().toLowerCase();
  const book = bookmakerFilter.value;
  const side = sideFilter.value;
  const minL5 = Number(minL5Filter.value || 0);

  const filtered = allProps.filter((p) => {
    if (book !== 'all' && p.bookmaker !== book) return false;
    if (side !== 'all' && p.side !== side) return false;
    const l5Pct = p.hitRates?.L5?.pct ?? -1;
    if (minL5 > 0 && l5Pct < minL5) return false;
    if (q) {
      const hay = `${p.playerName} ${p.marketLabel} ${p.bookmaker}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  propCountEl.textContent = `${filtered.length} prop${filtered.length === 1 ? '' : 's'}`;

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="10" class="empty">No matching props found.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered
    .map((p) => {
      const hr = p.hitRates || {};
      return `
        <tr>
          <td><strong>${p.playerName}</strong></td>
          <td><span class="book-tag">${p.bookmaker || '—'}</span></td>
          <td>${p.marketLabel || p.marketId || '—'}</td>
          <td>${(p.side || 'over').toUpperCase()} ${p.line ?? '—'}</td>
          <td>${p.price ?? '—'}</td>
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

async function loadProps(} else {
      allProps = DEMO_PROPS;
      statusBadge.textContent = payload.status === 'error' ? 'API ERROR' : 'NO LIVE PROPS';
      statusBadge.className = 'status-badge status-demo';
      lastUpdatedEl.textContent =
        payload.error ||
        `Status: ${payload.status} (0 active player props returned) · ${new Date(payload.lastUpdated).toLocaleString()}`;
    }) {
  try {
    const res = await fetch(`${DATA_URL}?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();

    if (payload.status === 'live' && Array.isArray(payload.props) && payload.props.length > 0) {
      allProps = payload.props;
      statusBadge.textContent = 'LIVE (ODDSPAPI)';
      statusBadge.className = 'status-badge status-live';
      lastUpdatedEl.textContent = `Last updated: ${new Date(payload.lastUpdated).toLocaleString()}`;
    } else {
      allProps = DEMO_PROPS;
      statusBadge.textContent = 'DEMO DATA';
      statusBadge.className = 'status-badge status-demo';
      lastUpdatedEl.textContent = payload.lastUpdated
        ? `Waiting for OddsPapi fixtures · Checked ${new Date(payload.lastUpdated).toLocaleString()}`
        : 'Demo preview — run GitHub Action to load live OddsPapi props';
    }
  } catch {
    allProps = DEMO_PROPS;
    statusBadge.textContent = 'DEMO DATA';
    statusBadge.className = 'status-badge status-demo';
    lastUpdatedEl.textContent = 'Showing demo data (data/props.json not generated yet)';
  }

  populateBookmakerDropdown(allProps);
  renderProps();
}
[searchInput, sportFilter, bookmakerFilter, sideFilter, minL5Filter].forEach((el) =>
  el.addEventListener('input', renderProps)
);
[searchInput, bookmakerFilter, sideFilter, minL5Filter].forEach((el) =>
  el.addEventListener('input', renderProps)
);
refreshBtn.addEventListener('click', loadProps);

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

loadProps();
