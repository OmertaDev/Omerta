import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';
if (process.env.DATABASE_URL) throw new Error('Retro verification requires a disposable local database.');
const executablePath = process.env.CHROMIUM_PATH || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
].find(fs.existsSync);
assert.ok(executablePath, 'Set CHROMIUM_PATH to an installed Chromium browser.');
const app = await buildServer();
let browser;
try {
  const token = (await app.inject({method:'POST',url:'/v1/auth/guest'})).json().token;
  assert.ok(token);
  const char = await app.inject({method:'POST',url:'/v1/character',headers:{authorization:'Bearer '+token},payload:{name:'Retro Test Player'}});
  assert.equal(char.statusCode,200);
  await app.listen({port:0,host:'127.0.0.1'});
  const origin='http://127.0.0.1:'+app.server.address().port;
  browser=await chromium.launch({executablePath,headless:true});
  const ctx=await browser.newContext({viewport:{width:1440,height:1000},reducedMotion:'reduce',serviceWorkers:'block'});
  await ctx.route('**/*',route=>route.request().url().startsWith(origin+'/')?route.continue():route.abort());
  await ctx.addInitScript(value=>{
    localStorage.setItem('omerta_token',value);
    localStorage.setItem('omerta_tour2','1');
    localStorage.setItem('omerta_welcomed','1');
  },token);
  const page=await ctx.newPage();const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(origin+'/?ui=retro',{waitUntil:'domcontentloaded'});
  const directory=page.locator('#retro-city-directory'),summary=directory.locator('summary');
  await summary.waitFor({timeout:20000});
  const ids=await directory.locator('[data-retro-tab]').evaluateAll(els=>els.map(e=>e.dataset.retroTab));
  assert.equal(ids.length,new Set(ids).size);assert(ids.length>=30);
  const open=async id=>{
    await summary.click();
    await directory.locator('[data-retro-tab="'+id+'"]').click();
    await page.locator('#tab-'+id+'.on').waitFor({timeout:8000});
    await page.locator('#tab-'+id+' [data-feel-loading]').waitFor({state:'hidden',timeout:10000});
    await page.waitForFunction(tab => document.querySelector('#retro-city-directory [aria-current="page"]')?.dataset.retroTab === tab,id,{timeout:8000});
    assert.equal(await directory.locator('[aria-current="page"]').getAttribute('data-retro-tab'),id);
  };
  if (!process.env.RETRO_MOBILE_ONLY) for(const id of ids) await open(id);
  await open('map');
  const atlasMap=page.getByRole('navigation',{name:'District Atlas'});
  await atlasMap.waitFor({timeout:8000});
  const truth=(await app.inject({method:'GET',url:'/v1/map',headers:{authorization:'Bearer '+token}})).json().districts;
  const edges=[...new Set(truth.flatMap(d=>d.neighbours.map(n=>[d.id,n].sort().join(':'))))].sort();
  const readEdges=()=>atlasMap.locator('[data-atlas-edge]').evaluateAll(nodes=>nodes.map(n=>n.dataset.atlasEdge).sort());
  assert.deepEqual(await readEdges(),edges);
  await atlasMap.locator('[data-atlas-district="docks"]').focus();
  await page.keyboard.press('Enter');
  const docks=page.locator('[data-atlas-card="docks"]');
  assert.equal(await docks.evaluate(e=>e.matches(':focus')),true);
  assert.equal(await docks.locator('[data-retro-deed-district]').count(),1);
  await docks.locator('[data-retro-deed-district]').click();
  const picker=page.locator('#retro-deed-building');
  await picker.waitFor();
  const id=await picker.locator('option').nth(1).getAttribute('value');
  await picker.selectOption(id);
  await page.locator('#deed-property-detail').getByText(id,{exact:false}).first().waitFor();
  for(const w of [390,320]){
    await page.setViewportSize({width:w,height:844});
    for(const id of ['streets','map','deeds','family','garage','law','portfolio']){
      await open(id);
      const size=await page.evaluate(()=>[innerWidth,document.documentElement.scrollWidth]);
      if(size[1]>size[0]+1)console.log(await page.evaluate(()=>Array.from(document.querySelectorAll('body *')).filter(e=>{const b=e.getBoundingClientRect();const s=getComputedStyle(e);return b.width>0&&b.right>innerWidth+4&&s.position!=='fixed'&&!e.closest('svg')}).slice(0,20).map(e=>[e.tagName,e.id,String(e.className),Math.round(e.getBoundingClientRect().right)])));
      assert(size[1]<=size[0]+1,id+': page overflows at '+w+' ('+size[1]+')');
    }
  }
  {
    await open('family');
    await page.getByRole('heading',{name:'Family Switchboard',exact:true}).waitFor();
    assert.equal(await page.getByText('no families yet',{exact:false}).count(),1);
    await app.pool.query("INSERT INTO gangs (id,name,tag) VALUES ('retro-family','Relay Family','RLY')");
    await page.reload();
    await open('family');
    const outfit=page.locator('#tab-family [data-join]').first();
    const outfitId=await outfit.getAttribute('data-join');
    const joined=page.waitForResponse(r=>r.url()===origin+'/v1/gangs/'+outfitId+'/join'&&r.request().method()==='POST');
    await outfit.click();
    assert.equal((await joined).status(),200);
    const membership=(await app.inject({method:'GET',url:'/v1/me',headers:{authorization:'Bearer '+token}})).json().character.gang;
    assert.equal(membership.id,outfitId);
    assert.equal(membership.role,'soldier');
    const relay=page.getByRole('navigation',{name:'Family channels'});
    const roster=relay.getByRole('button',{name:'Roster',exact:true});
    await roster.focus();
    await page.keyboard.press('Enter');
    const drawer=page.locator('#tab-family [data-sect="fam-members"]');
    assert(await drawer.evaluate(el=>el.open));
    assert(await drawer.locator('summary').evaluate(el=>el===document.activeElement));
    await drawer.getByText('Retro Test Player',{exact:true}).waitFor();
    assert.match(await page.locator('#tab-family h2').filter({hasText:'you are soldier'}).first().textContent(),/soldier/);
    assert.equal(await page.locator('#tab-family #war-go').count(),0);
    await page.reload();
    await open('family');
    await page.locator('#tab-family [data-sect="fam-members"][open]').waitFor();
    assert.equal(await page.locator('#tab-family [data-retro-family-channel="fam-members"]').getAttribute('aria-controls'),'retro-fam-members');
    console.log('Family Switchboard: real enrollment, role, roster, keyboard channel, and reload persistence.');
  }
  await page.goto(origin+'/?ui=classic');
  await page.locator('#tab-start.on').waitFor();
  assert.equal(await page.locator('#retro-city-directory').count(),0);
  assert.deepEqual(errors,[]);
  console.log('Retro: '+ids.length+' native destinations; 14 mobile destination checks; classic rollback unchanged.');
} finally {
  if(browser)await browser.close();
  await app.close();
}
