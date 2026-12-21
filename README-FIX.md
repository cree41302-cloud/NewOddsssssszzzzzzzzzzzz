# Edgeboard Quick Upload Guide

1. **Unzip** this archive on your computer.
2. **Upload root files** to the top level of `cree41302-cloud/edgeboard` via **Add file → Upload files**:
   - `index.html`, `styles.css`, `app.js`, `manifest.json`, `sw.js`, `offline.html`, `icon-192.png`, `icon-512.png`
3. **Update the two automation files** (recommended via **Edit** on GitHub because GitHub's web uploader can ignore hidden `.github/` folders):
   - Replace `scripts/update-props.js`
   - Replace `.github/workflows/update-props.yml`
4. **Verify secret & run:**
   - **Settings → Secrets and variables → Actions** → confirm `ODDSPAPI_API_KEY` is saved.
   - **Actions → Update Edgeboard Props → Run workflow**.
   - Hard-refresh your live GitHub Pages site (`Ctrl+Shift+R` / `Cmd+Shift+R`).
5. **If it still shows demo/empty:** Open the failed/completed Action run → **Fetch OddsPapi NBA & NFL props** log and paste the last few lines (never paste your API key).
