"""Exercise delayed number reservations against the SLV UI with synthetic local routes."""
import asyncio
import json
import os
from pathlib import Path
import time
from playwright.async_api import async_playwright, expect

ROOT = Path(__file__).resolve().parent.parent
ORIGIN = "http://localhost:18721"

async def run():
    async with async_playwright() as p:
        launch = {"args": ["--no-sandbox", "--disable-dev-shm-usage", "--no-proxy-server"]}
        if os.environ.get("CHROMIUM_PATH"):
            launch["executable_path"] = os.environ["CHROMIUM_PATH"]
        browser = await p.chromium.launch(**launch)
        page = await browser.new_page()
        released_quotes = asyncio.Event()
        requested_quote = asyncio.Event()
        requested_invoice = asyncio.Event()
        release_invoice = asyncio.Event()
        finished_quote = asyncio.Event()
        dialogs = []
        saved = []
        sample = dict(id="sample-exist", type="quotation", number="SLV-Q-0099", date="2026-05-01", customer="Sample saved", items=[dict(description="Sample work", qty=1, rate=10)])
        async def alert(dialog):
            dialogs.append(dialog.message)
            await dialog.accept()
        page.on("dialog", alert)
        async def route_api(route):
            request = route.request
            suffix = request.url.removeprefix(ORIGIN)
            if suffix == "/":
                return await route.fulfill(body=(ROOT / "index.html").read_bytes(), content_type="text/html")
            if suffix == "/api/session":
                return await route.fulfill(json=dict(authenticated=True, expiresAt=int(time.time()*1000)+3600000))
            if suffix == "/api/settings":
                return await route.fulfill(json=dict(business=dict(name="Sample business")))
            if suffix == "/api/docs":
                if request.method != "GET":
                    saved.append(request.post_data_json)
                    return await route.fulfill(json=dict(ok=True))
                return await route.fulfill(json=dict(documents=[sample]))
            if suffix == "/api/number":
                doc_type = request.post_data_json["type"]
                if doc_type == "quotation":
                    requested_quote.set()
                    await released_quotes.wait()
                    await route.fulfill(json=dict(number="SLV-Q-0100"))
                    finished_quote.set()
                    return
                requested_invoice.set()
                await release_invoice.wait()
                return await route.fulfill(json=dict(number="SLV-B-0005"))
            return await route.fulfill(status=404)
        await page.route(ORIGIN+"/**", route_api)
        await page.goto(ORIGIN+"/")
        await asyncio.wait_for(requested_quote.wait(), 5)
        await page.locator("#invoiceTab").click()
        await asyncio.wait_for(requested_invoice.wait(), 5)
        await page.locator("#customer").fill("Sample buyer")
        await page.locator(".item-name").first.fill("Sample service")
        await page.locator("#saveBtn").click()
        assert not saved, "Unreserved local fallback was saved"
        assert any("document number" in message.lower() for message in dialogs), dialogs
        release_invoice.set()
        await expect(page.locator("#docNo")).to_have_value("SLV-B-0005")
        await expect(page.locator("#pDocNo")).to_have_text("SLV-B-0005")
        released_quotes.set()
        await asyncio.wait_for(finished_quote.wait(), 5)
        await page.wait_for_timeout(100)
        await expect(page.locator("#docNo")).to_have_value("SLV-B-0005")
        await page.locator("#saveBtn").click()
        assert len(saved) == 1 and saved[0]["number"] == "SLV-B-0005" and saved[0]["type"] == "invoice", saved
        await page.locator('[data-open="sample-exist"]').click()
        await expect(page.locator("#docNo")).to_have_value("SLV-Q-0099")
        await expect(page.locator("#pDocNo")).to_have_text("SLV-Q-0099")
        print("PASS delayed reservation, stale response, ready preview, saved invoice, reopening existing record", flush=True)
        await browser.close()

if __name__ == "__main__":
    asyncio.run(run())
