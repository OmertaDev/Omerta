import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL, 'Requires a disposable fixture');
const app = await buildServer();
let browser;
try {
  await app.listen({host:'127.0.0.1', port:0});
  const origin = 'http://127.0.0.1:'+app.server.address().port;
  const response = await app.inject({method:'GET', url:'/wiki'});
  assert.equal(response.statusCode, 200);
  const discovery = await app.inject({method:'GET', url:'/llms.txt'});
  assert.equal(discovery.statusCode, 200);
  assert.match(discovery.body, /Manual Streets crimes use a required lock challenge/);
  const html = response.body.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  assert.match(html, /<section\b[^>]*\bid="coreloop"/, 'Core rules must be in initial HTML');
  assert.match(html, /<section\b[^>]*\bid="task-puzzles"/);
  const ids = [...html.matchAll(/<section\b[^>]*\bid="([^"]+)"/g)].map(match=>match[1]);
  assert(ids.length >= 50, 'Full chapter index, not excerpts');
  assert.equal(new Set(ids).size, ids.length, 'Unique chapter anchors');
  const executablePath = [process.env.CHROMIUM_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium']
    .find(path=>path&&fs.existsSync(path));
  assert(executablePath, 'Chromium required');
  browser = await chromium.launch({executablePath, headless:true});
  for (const [width, javaScriptEnabled] of [[390,false],[390,true],[1440,true]]) {
    const context = await browser.newContext({viewport:{width,height:width===390?844:1000}, javaScriptEnabled,
      reducedMotion:'reduce',serviceWorkers:'block'});
    await context.route('**/*', route=>route.request().url().startsWith(origin+'/')?route.continue():route.abort());
    const page = await context.newPage(), writes=[], errors=[];
    page.on('pageerror', error=>errors.push(error.message));
    page.on('request', request=>{if (!['GET','HEAD'].includes(request.method())) writes.push(request.url());});
    await page.goto(origin+'/wiki#task-puzzles');
    const tasks=page.locator('#task-puzzles');
    await tasks.getByRole('heading',{name:'Task puzzles'}).waitFor();
    assert.equal(await page.locator('#doc section').count(),ids.length);
    assert.match(await tasks.innerText(), /required.*lock|lock.*required/i);
    assert(!/offer optional preparation/i.test(await tasks.innerText()));
    if (process.env.OMERTA_CODEX_CAPTURE && javaScriptEnabled) {
      await page.locator('#task-puzzles').evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
      await page.screenshot({path:process.env.OMERTA_CODEX_CAPTURE+'-'+width+'.png',animations:'disabled'});
    }
    if (javaScriptEnabled) {
      if (width === 390) await page.getByRole('button',{name:'Browse sections'}).click();
      const search=page.getByRole('searchbox');
      await search.fill('required lock challenge');
      await page.locator('#search-results a[href="#task-puzzles"]').waitFor();
      await search.fill('cathedral nerve');
      await page.locator('#search-results a[href="#city"]').waitFor();
      await search.fill('zznoresult112233');
      await page.getByRole('heading',{name:'Nothing matches'}).waitFor();
      await search.press('Escape');
      await tasks.getByRole('heading',{name:'Task puzzles'}).waitFor();
      assert.equal(await search.inputValue(),'');
    } else {
      await page.getByRole('link',{name:'Learn the core loop'}).click();
      await page.waitForURL(origin+'/wiki#coreloop');
      await page.locator('#coreloop h2').waitFor();
    }
    assert.deepEqual(errors,[]);
    assert.deepEqual(writes,[]);
    await context.close();
    console.log(width+'px JS='+javaScriptEnabled+': '+ids.length+' chapters, anchors and zero writes');
  }
} finally { await browser?.close(); await app.close(); }
