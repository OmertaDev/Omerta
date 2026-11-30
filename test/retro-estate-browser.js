import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Use disposable in-game estates.');
process.env.INVITE_MODE='off';
process.env.RATE_LIMIT='off';
const executablePath=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium'].find(f=>f&&fs.existsSync(f));
assert(executablePath);
const app=await buildServer();
let browser;
try {
  await app.listen({host:'127.0.0.1',port:0});
  const origin='http://127.0.0.1:'+app.server.address().port;
  const api=async(method,url,token,payload)=>{
    const r=await app.inject({method,url,headers:token?{authorization:'Bearer '+token}:{},payload});
    assert.equal(r.statusCode,200,url+' '+r.body);
    return r.json();
  };
  browser=await chromium.launch({executablePath,headless:true});
  for(const width of [390,1440]){
    const {token}=await api('POST','/v1/auth/guest');
    await api('POST','/v1/character',token,{name:'House Test '+width});
    const {character}=await api('GET','/v1/me',token);
    await app.pool.query('UPDATE account_persistent SET omr=5000 WHERE account_id=(SELECT account_id FROM characters WHERE id=$1)',[character.id]);
    const read=()=>api('GET','/v1/estate',token);
    const context=await browser.newContext({viewport:{width,height:width===390?844:1000},reducedMotion:'reduce',serviceWorkers:'block'});
    await context.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort());
    await context.addInitScript(token=>{
      localStorage.setItem('omerta_token',token);localStorage.setItem('omerta_tour2','1');localStorage.setItem('omerta_welcomed','1');
    },token);
    const page=await context.newPage(),errors=[],posts=[];
    page.setDefaultTimeout(12000);
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',r=>{ if(r.method()==='POST') posts.push(new URL(r.url()).pathname); });
    const open=async()=>{
      const dir=page.locator('#retro-city-directory');
      await dir.locator('summary').waitFor();
      const modal=page.locator('.modal-bg[data-managed-dialog]:visible').first();
      if(await modal.count()){await page.keyboard.press('Escape'); await modal.waitFor({state:'hidden'});}
      await dir.locator('summary').click();
      await dir.locator('[data-retro-tab="estate"]').click();
    };
    const panel=page.getByRole('region',{name:'Estate Register'});
    await page.goto(origin+'/?ui=retro');
    await open();
    await panel.waitFor({timeout:6000});
    const before=await read();
    assert.equal(before.tier,0);
    await panel.getByText('No estate yet',{exact:true}).waitFor();
    const money=(n)=>Math.floor(n).toLocaleString('en-US')+' OMR';
    await panel.locator('[data-retro-estate-next]').getByText(money(before.nextTier.omr),{exact:true}).waitFor();
    await panel.getByRole('button',{name:'View property',exact:true}).press('Enter');
    assert(await page.locator('#retro-estate-property').evaluate(e=>e===document.activeElement));
    assert.deepEqual(posts,[],'Opening the property record is not an upgrade.');
    const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/v1/estate/upgrade');
    await page.locator('#est-up').click();
    const reply=await response;
    assert.equal(reply.status(),200,await reply.text());
    const after=await read();
    assert.equal(after.tier,1);
    assert.equal(Number(before.omr)-Number(after.omr),before.nextTier.omr);
    await panel.getByText(after.tierName,{exact:true}).waitFor();
    await panel.locator('[data-retro-estate-spent]').getByText(money(after.spent),{exact:true}).waitFor();
    await panel.getByRole('button',{name:'View household',exact:true}).press('Enter');
    assert(await page.locator('#retro-estate-household').evaluate(e=>e===document.activeElement));
    const to=process.env.OMERTA_ESTATE_CAPTURE;
    if(to){
      await panel.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
      await page.screenshot({path:to+'-'+width+'.png',animations:'disabled'});
    }
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
    await page.reload();
    await open();
    await panel.getByText(after.tierName,{exact:true}).waitFor();
    assert.deepEqual(posts,['/v1/estate/upgrade']);
    assert.deepEqual(errors,[]);
    await page.goto(origin+'/?ui=classic');
    await page.locator('#screen-main').waitFor();
    await page.locator('#tab-control-estate').evaluate(el=>el.click());
    await page.locator('#tab-estate.on #est-up').waitFor();
    assert.equal(await panel.count(),0);
    await context.close();
    console.log('Estate Register '+width+'px: actual locked/owned tier, read-only jumps, one purchase, exact in-game OMR and reload; classic intact.');
  }
} finally { if(browser) await browser.close(); await app.close(); }
