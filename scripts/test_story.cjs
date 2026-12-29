// node --test scripts/test_story.cjs (requires Playwright/Chromium and the project Python environment)
const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const python = process.env.PYTHON || path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
// A new ASGI process per request makes persistence across restarts observable.
// No live port, desktop user data, worker or model connection is needed.
const fixture = `
import sys, asyncio, json, httpx
from backend import database
from backend.config import settings
from main import app
database.DATABASE_PATH = sys.argv[1]
settings.API_KEY = 'test-only'
async def main():
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1") as client:
        response = await client.request(sys.argv[2], sys.argv[3], content=sys.argv[4], headers={
            "Content-Type": "application/json", "Authorization": "Bearer test-only", "X-User-Id": "story-test"})
        print(json.dumps([response.status_code, response.json()]))
asyncio.run(main())
`;

test('play, reopen, fork and change characters without losing either branch', async t => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qagent-story-'));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1180, height: 780 } });
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => { window.__QAGENT_RUNTIME__ = { apiBase: 'https://story.test' }; });
    await page.route('https://story.test/api/stories**', async route => {
        const r = route.request();
        const data = execFileSync(python, ['-c', fixture, path.join(temp, 'isolated.db'),
            r.method(), new URL(r.url()).pathname, r.postData() || ''], { cwd: root, encoding: 'utf8' });
        const [status, json] = JSON.parse(data.trim().split('\n').pop());
        await route.fulfill({ status, json, headers: { 'Access-Control-Allow-Origin': '*' } });
    });
    const scene = title => page.locator('#scene-title', { hasText: title }).waitFor();
    const choose = text => page.locator('#actions button', { hasText: text }).click();
    await page.goto(pathToFileURL(path.join(root, 'frontend/story.html')).href);
    await choose('守灯人');
    await choose('用灯语');
    await choose('红邮筒');
    await scene('给长大后的我');
    if (process.env.QAGENT_STORY_SCREENSHOT) await page.screenshot({ path: process.env.QAGENT_STORY_SCREENSHOT });
    await page.reload();
    await scene('给长大后的我');
    assert.equal(await page.locator('#history li').count(), 2);
    await choose('写一封回信');
    await scene('迟到十年的邮票');
    await page.click('#past summary');
    await page.locator('#history button').last().click();
    await scene('给长大后的我');
    await choose('热牛奶');
    await scene('两杯牛奶');
    await page.click('#new');
    await choose('修船匠');
    await scene('船底的敲门声');
    await page.reload();
    await scene('船底的敲门声');
    assert.equal(await page.locator('#archive button').count(), 3);
    await page.locator('#archive button', { hasText: '迟到十年的邮票' }).click();
    await scene('迟到十年的邮票');
    await page.setViewportSize({ width: 390, height: 780 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(errors, []);
});
