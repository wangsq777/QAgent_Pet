// node --test scripts/test_briefing.cjs (requires Playwright, Chromium and .venv)
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const python = process.env.PYTHON || path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const fixture = `
import asyncio, json, sys
from unittest.mock import AsyncMock, patch
from backend.routers import briefing
body = briefing.Briefing(**json.load(sys.stdin))
with patch.object(briefing, "owned", AsyncMock()), patch.object(briefing, "wiki_extract", AsyncMock(side_effect=ValueError("offline"))):
    print(json.dumps(asyncio.run(briefing.build_briefing("dog", body, None))))
`;

test('offline comparison, explicit consent, errors and small screen', async t => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1180, height: 780 } });
    page.setDefaultTimeout(7000);
    const errors = [], sent = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
        window.__QAGENT_RUNTIME__ = { apiBase: 'https://briefing.test', apiKey: 'test-only' };
        localStorage.setItem('qagent_session_id', 'dog');
        localStorage.setItem('qagent_user_id', 'alice');
    });
    await page.route('https://briefing.test/api/sessions/dog/briefing', async route => {
        const request = route.request();
        assert.equal(request.method(), 'POST');
        assert.equal(request.headers()['x-user-id'], 'alice');
        assert.equal(request.headers().authorization, 'Bearer test-only');
        sent.push(request.postDataJSON());
        const body = execFileSync(python, ['-B', '-c', fixture], { cwd: root, input: request.postData(), encoding: 'utf8' });
        await route.fulfill({ json: JSON.parse(body.trim().split('\n').pop()), headers: { 'Access-Control-Allow-Origin': '*' } });
    });
    await page.goto(pathToFileURL(path.join(root, 'frontend/briefing.html')).href);
    await page.click('#example');
    await page.click('#submit');
    await page.waitForSelector('#results .conflict');
    assert.equal(sent[0].consent, false);
    assert.equal(sent[0].materials.length, 2);
    assert.equal(await page.locator('.evidence li').count(), 4);
    assert.equal(await page.locator('.evidence .consistent').count(), 2);
    assert.equal(await page.locator('.evidence .rumor').count(), 1);
    assert.equal(await page.locator('.evidence .confirmed_by_source').count(), 1);
    await page.setViewportSize({ width: 390, height: 780 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.fill('#url', 'https://zh.wikipedia.org/wiki/A');
    await page.click('#submit');
    assert.match(await page.innerText('#results'), /勾选/);
    assert.equal(sent.length, 1);
    await page.check('#consent');
    await page.fill('#url', 'https://zh.wikipedia.org/wiki/B');
    assert.equal(await page.isChecked('#consent'), false);
    await page.check('#consent');
    await page.click('#submit');
    await page.waitForSelector('#results .conflict');
    assert.match(await page.innerText('#results'), /未能读取/);
    assert.equal(await page.isChecked('#consent'), false);
    assert.equal(sent[1].consent, true);
    await page.click('.material button');
    await page.fill('.material textarea', '2026年1月1日，<img src=x onerror="alert(1)">。');
    await page.fill('#url', '');
    await page.click('#submit');
    await page.waitForSelector('#results blockquote');
    assert.equal(await page.locator('#results img').count(), 0);
    assert.match(await page.innerText('#results'), /<img/);
    assert.deepEqual(errors, []);
});
