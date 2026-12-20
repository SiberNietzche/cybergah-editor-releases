import asyncio, sys, time, json
from playwright.async_api import async_playwright
OUT = sys.argv[1]
FMT = sys.argv[2] if len(sys.argv) > 2 else "mp4"
async def main():
    async with async_playwright() as p:
        b = await p.chromium.connect_over_cdp("http://127.0.0.1:9333")
        page = None
        for _ in range(60):
            for c in b.contexts:
                for pg in c.pages:
                    if "1420" in pg.url: page = pg
            if page: break
            await asyncio.sleep(1)
        page.on("console", lambda m: print("console:", m.type, m.text[:200]) if m.type in ("error","warning") else None)
        await page.wait_for_function("!!window.__kurguEditor", timeout=60000)
        await page.evaluate("""(out) => {
          if (!window.__origFetch) window.__origFetch = window.fetch;
          window.__saveTo = out;
          window.fetch = (u, o) => String(u).includes('plugin%3Adialog%7Csave')
            ? Promise.resolve(new Response(JSON.stringify(window.__saveTo), { headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'ok' } }))
            : window.__origFetch(u, o);
        }""", OUT)
        st = await page.evaluate("(() => { const s = window.__kurguEditor.getState(); return {tracks: s.project.tracks.length, ffmpeg: s.ffmpeg} })()")
        print(st)
        await page.evaluate("window.__kurguEditor.getState().openDialog(null)")
        await asyncio.sleep(0.5)
        await page.evaluate("window.__kurguEditor.getState().openDialog('export')")
        await page.wait_for_selector(".export-form")
        await page.click(f".format-grid button:has-text('{FMT.upper()}')")
        t0 = time.time()
        await page.click(".modal-actions .btn.primary")
        last = None
        while time.time() - t0 < 600:
            txt = await page.evaluate("""(() => { const m = document.querySelector('.modal'); if (!m) return 'no modal';
               const r = m.querySelector('.export-result'); if (r) return 'DONE ' + r.innerText.replace(/\\s+/g,' ');
               const pr = m.querySelector('.export-progress'); if (pr) return 'RUN ' + pr.innerText.replace(/\\s+/g,' ').slice(0,120);
               return 'SETUP'; })()""")
            if txt != last:
                print(f"{time.time()-t0:6.1f}s {txt}")
                last = txt
            if txt.startswith("DONE"): break
            await asyncio.sleep(0.25)
asyncio.run(main())
