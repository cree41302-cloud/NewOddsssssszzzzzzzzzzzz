# Edgeboard — OddsPapi Ultra-Saver Edition

Rebuilt to squeeze **10× more refreshes** out of OddsPapi v4's **250 free requests/month** by switching from per-game `/v4/odds` calls (~14–15 req/run) to whole-league **`GET /v4/odds-by-tournaments`** (~2 req/run steady-state for ALL upcoming games across NBA + NFL + MLB + NHL).

## Credit Cost Comparison (250 Free Requests / Month)

| Mode | Steady-State Cost / Run | Est. Full Refreshes / Month | What You Get |
| --- | --- | --- | --- |
| Old per-game mode (`full_board`) | ~14–15 req | ~17 | Only 3 games/league + scores |
| **Ultra-Saver (`max_books=2`, default)** | **2 req** | **~123** | **ALL upcoming games across up to 5 leagues**, 2 books (+EV & Arb active), free CLV |
| Ultra-Saver (`max_books=1`) | **1 req** | **~245** | ALL upcoming games from 1 sharp book (e.g., `pinnacle`), free CLV |
| Ultra-Saver (`max_books=3`) | **3 req** | **~82** | ALL upcoming games across 3 books, richer +EV & Arb, free CLV |
| History Only (`history_only`) | **0 req** | **Unlimited** | Refreshes `/v4/account` quota + settled `/v4/historical-odds` CLV charts |

*Run 1 uses ~5 requests total for one-time setup (1 `/v4/markets` cached 90 days + 2 `/v4/odds-by-tournaments` + 2 one-time `/v4/fixtures` calls to cache NBA & NFL team names permanently). Every run after that skips `/v4/markets`, `/v4/fixtures`, and `/v4/scores` completely.*

## Persistent Zero-Credit Caches (`data/`)
All committed automatically by GitHub Actions so nothing expires:
- `data/markets-cache.json` — 90-day market catalog cache (saves 1 req/run).
- `data/participants-cache.json` — permanent team ID → name/abbreviation cache (saves 1 req/league/run).
- `data/known-fixtures.json` — tracks every seen fixture so finished games feed FREE `/v4/historical-odds` without calling `/v4/fixtures?statusId=2`.
- `data/historical-etags.json` — `ETag` / `If-None-Match` cache for 304 responses.
- `data/book-access-cache.json` — remembers any 403-restricted bookmaker slugs for 30 days so no call is wasted retrying them.
- `data/scores-cache.json` — permanent cache for optional final scores (`include_scores: false` by default).

## Setup / Upgrade Steps
1. Upload/replace root files: `index.html`, `app.js`, `sw.js` (plus `styles.css`, `manifest.json`, `offline.html`, `icon-192.png`, `icon-512.png` if starting fresh).
2. Replace `scripts/update-free-tier.js` and `.github/workflows/update-edgeboard.yml`.
3. Keep your `ODDSPAPI_API_KEY` secret in **Settings → Secrets and variables → Actions**.
4. Run **Actions → Update Edgeboard (Free Tier) → Run workflow** (defaults: `mode=ultra_saver`, `leagues=NBA,NFL`, `max_books=2`, `max_credits_per_run=5`).
   - Tip: Want MLB & NHL too? Type `NBA,NFL,MLB,NHL` in `leagues` — **same 2 credits/run!**
5. Hard-refresh your GitHub Pages site (`Ctrl+Shift+R` / `Cmd+Shift+R`).
