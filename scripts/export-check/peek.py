import asyncio,sys
from playwright.async_api import async_playwright
async def main():
    async with async_playwright() as p:
        b = await p.chromium.connect_over_cdp("http://127.0.0.1:9333")
        pg=[pg for c in b.contexts for pg in c.pages if "1420" in pg.url][0]
        print(await pg.evaluate(sys.argv[1]))
asyncio.run(main())
