import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';
import { PACING } from '../src/rules.ts';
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
  const retiredRendererRequests=[];
  page.on('request', request=>{
    if (/\/(?:city-scene\.(?:js|css)|city-world-layout\.js|vendor\/phaser\.js)$/.test(new URL(request.url()).pathname)) retiredRendererRequests.push(request.url());
  });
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
  assert.equal(await page.getByRole('button',{name:'Walk the city',exact:true}).count(),0,'Retired character movement must never be offered in the retro Atlas.');
  assert.equal(await page.locator('#tab-map canvas,.retro-city-walk').count(),0);
  assert.deepEqual(retiredRendererRequests,[]);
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
  // In the same local browser, follow the server-issued case without substituting any receipt.
  const authHeaders={authorization:'Bearer '+token};
  const me=async ()=>(await app.inject({method:'GET',url:'/v1/me',headers:authHeaders})).json().character;
  const who=(await me()).id;
  const readCase=async ()=>(await app.inject({method:'GET',url:'/v1/deeds/discovery?district=docks',headers:authHeaders})).json();
  const detail=page.locator('#deed-property-detail');
  const seedLevel=level=>app.pool.query("UPDATE characters SET respect=$1,loc='docks',energy=100,cash=100000 WHERE id=$2",[(level-1)**2*PACING.LEVEL_DIVISOR,who]);
  const building='docks-0001';
  const openDockFile=async ()=>{
    await summary.waitFor();
    const modal=page.locator('.modal-bg[data-managed-dialog]:visible');
    if(await modal.count()){
      assert.match(await modal.first().innerText(),/YOUR CASH IS EXPOSED/);
      await page.keyboard.press('Escape');
      await modal.first().waitFor({state:'hidden',timeout:5000});
    }
    await open('map');
    await page.locator('[data-retro-deed-district="docks"]').click();
    await picker.locator('option[value="'+building+'"]').waitFor({state:'attached'});
    await picker.selectOption(building);
    await detail.getByText(building,{exact:false}).first().waitFor();
  };
  const clickPost=async (selector,path)=>{
    const sent=page.waitForResponse(r=>r.url()===origin+path&&r.request().method()==='POST');
    await detail.locator(selector).click();
    const res=await sent;
    assert.equal(res.status(),200,await res.text());
    return res.json();
  };
  await seedLevel(24);
  await page.reload({waitUntil:'networkidle'});
  await openDockFile();
  const locked=await me();
  assert.equal(locked.level,24);
  await detail.getByText(/cannot act right now/).waitFor();
  const docket=detail.getByRole('region',{name:'Property case file'});
  await docket.getByRole('progressbar',{name:'Investigation progress'}).waitFor();
  assert.equal(await docket.getByRole('progressbar').getAttribute('value'),'0');
  assert.equal(await docket.getByText('Read only',{exact:true}).count(),1);
  assert.equal(await detail.locator('#deed-investigate,#deed-property-claim').count(),0);
  assert.equal((await me()).energy,locked.energy);
  assert.equal((await readCase()).buildings.find(b=>b.id===building).steps,0);
  await seedLevel(25);
  await page.reload({waitUntil:'networkidle'});
  await openDockFile();
  assert.equal((await me()).level,25);
  const hops=[];
  for(let next=1;next<=4;next++){
    const board=await readCase(), entry=board.buildings.find(b=>b.id===building), o=entry.objective;
    assert(o?.actionId);
    if(board.currentDistrict!==o.requiredDistrict){
      const before=await me();
      const reply=await clickPost('#deed-objective-travel','/v1/travel/'+o.requiredDistrict);
      const after=await me();
      assert.equal(reply.loc,o.requiredDistrict);
      assert.equal(after.loc,o.requiredDistrict);
      assert(reply.cost>0);
      assert.equal(Number(before.cash)-Number(after.cash),reply.cost);
      hops.push(reply.loc);
      await detail.getByText(building,{exact:false}).first().waitFor();
    }
    const reply=await clickPost('#deed-investigate','/v1/deeds/investigate');
    assert.equal(reply.steps,next);
    assert.equal(reply.energySpent,board.config.energyPerStep);
    await detail.getByText(new RegExp('Investigation '+next+'/4')).waitFor();
    assert.equal(await docket.getByRole('progressbar').getAttribute('value'),String(next));
  }
  assert.deepEqual(hops,['foundry','canal','docks']);
  const earned=await readCase();
  await detail.locator('#deed-property-claim').waitFor();
  await docket.getByText('Claim earned',{exact:true}).waitFor();
  assert.equal(await docket.getByText('Claim earned',{exact:true}).count(),1);
  assert.equal(earned.primaryClaimed,false,'Finishing the case must not automatically claim.');
  await detail.locator('#deed-property-name').fill('Relay Row');
  const deed=await clickPost('#deed-property-claim','/v1/deeds/claim');
  assert.equal(deed.building.id,building);
  assert.equal((await readCase()).primaryClaimed,true);
  assert.deepEqual(retiredRendererRequests,[]);
  console.log('Retro Deed case: level-24 read only; 4 real objectives, 3 exact fare receipts, separate earned claim.');
  for(const w of [390,320]){
    await page.setViewportSize({width:w,height:844});
    for(const id of ['streets','map','deeds','family','garage','law','portfolio']){
      await open(id);
      if(id==='map') assert.equal(await page.getByRole('button',{name:'Walk the city',exact:true}).count(),0,'No retired walking mode on mobile');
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
  const returningToken=(await app.inject({method:'POST',url:'/v1/auth/guest'})).json().token;
  assert.ok(returningToken);
  const returningCharacter=await app.inject({method:'POST',url:'/v1/character',headers:{authorization:'Bearer '+returningToken},payload:{name:'Returning Retro'}});
  assert.equal(returningCharacter.statusCode,200);
  const installed=await browser.newContext({viewport:{width:390,height:844},reducedMotion:'reduce'});
  try {
    const returning=await installed.newPage();
    returning.on('pageerror',e=>errors.push(e.message));
    await returning.goto(origin+'/wiki',{waitUntil:'domcontentloaded'});
    await returning.evaluate(async token=>{
      await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
      localStorage.setItem('omerta_token',token);
      localStorage.setItem('omerta_tour2','1');
      localStorage.setItem('omerta_welcomed','1');
    },returningToken);
    await returning.waitForFunction(()=>!!navigator.serviceWorker.controller);
    await returning.evaluate(async ()=>{
      const name=(await caches.keys()).find(k=>k.startsWith('omerta-shell-'));
      if(!name) throw Error('No installed shell cache');
      const cache=await caches.open(name);
      await cache.put('/retro-console.js?v=20261128-2',new Response('window.__staleRetroJS = true;',{headers:{'content-type':'application/javascript'}}));
      await cache.put('/retro-console.css?v=20261128-2',new Response('html { --stale-retro: yes; }',{headers:{'content-type':'text/css'}}));
    });
    await returning.goto(origin+'/?ui=retro',{waitUntil:'domcontentloaded'});
    await returning.locator('#retro-city-directory > summary').waitFor();
    const actual=await returning.evaluate(()=>[
      (document.querySelector('script[src^="/dist/omerta-core."]')||document.querySelector('script[src^="/retro-console.js"]'))?.getAttribute('src'),
      (document.querySelector('link[href^="/dist/omerta-core-post."]')||document.querySelector('link[href^="/retro-console.css"]'))?.getAttribute('href'),
    ]);
    for(const url of actual) assert.match(url,/(?:\.[a-f0-9]{12}\.(?:js|css)|&client=[a-f0-9]{16})$/);
    assert.equal(await returning.evaluate(()=>window.__staleRetroJS),undefined);
    assert.equal(await returning.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue('--stale-retro')),'');
    const shell=returning.locator('#retro-city-directory');
    await shell.locator('summary').click();
    await shell.locator('[data-retro-tab="map"]').click();
    const atlas=returning.getByRole('navigation',{name:'District Atlas'});
    await atlas.locator('[data-atlas-district="docks"]').click();
    assert.equal(await returning.locator('[data-atlas-card="docks"]').evaluate(e=>e.matches(':focus')),true);
    await returning.goto(origin+'/?ui=classic',{waitUntil:'domcontentloaded'});
    await returning.locator('#tab-start.on').waitFor();
    assert.equal(await returning.locator('#retro-city-directory').count(),0);
    assert.equal(await returning.locator('html').getAttribute('data-omerta-skin'),null);
    assert.equal(await returning.evaluate(()=>!!navigator.serviceWorker.controller),true);
    assert.match(await returning.evaluate(async ()=>(await caches.match('/retro-console.js?v=20261128-2')).text()),/__staleRetroJS/);
    console.log('Installed returning player: current Atlas works with old cached JS/CSS, classic fallback on same browser.');
  } finally { await installed.close(); }
  assert.deepEqual(errors,[]);
  console.log('Retro: '+ids.length+' native destinations; 14 mobile destination checks; classic rollback unchanged.');
} finally {
  if(browser)await browser.close();
  await app.close();
}
