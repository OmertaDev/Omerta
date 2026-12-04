import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { businessDeskFixture } from './lib/business-control-desk-fixture.js';

const executablePath=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium'].find(f=>f&&fs.existsSync(f));
assert(executablePath);
const f=await businessDeskFixture([{label:'retro-phone'},{label:'retro-desktop'}]);
let browser;
try{
  browser=await chromium.launch({executablePath,headless:true});
  for(const [i,width] of [390,1440].entries()){
    const s=f.scenarios[i], {maker}=s.actors, input=s.inputs[0];
    const context=await browser.newContext({viewport:{width,height:width===390?844:1000},reducedMotion:'reduce',isMobile:width===390,hasTouch:width===390,serviceWorkers:'block'});
    await context.route('**/*',r=>new URL(r.request().url()).origin===new URL(f.origin).origin?r.continue():r.abort());
    await context.addInitScript(token=>{
      localStorage.setItem('omerta_token',token);localStorage.setItem('omerta_tour2','1');localStorage.setItem('omerta_welcomed','1');
    },maker.token);
    const page=await context.newPage(),errors=[],posts=[];
    page.setDefaultTimeout(14000);
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',r=>{if(r.method()==='POST')posts.push(new URL(r.url()).pathname);});
    await page.addLocatorHandler(page.locator('[data-tipok]'),async locator=>locator.click());
    await page.addLocatorHandler(page.locator('#welcome:not(.hidden)'),async()=>page.locator('#tour-skip').click());
    const open=async(skin)=>{
      await page.goto(f.origin+'/?ui='+skin);
      await page.locator('#screen-main:not(.hidden)').waitFor();
      const modal=page.locator('.modal-bg[data-managed-dialog]:visible').first();
      if(await modal.count()){await page.keyboard.press('Escape'); await modal.waitFor({state:'hidden'});}
      if(skin==='retro'){
        const dir=page.locator('#retro-city-directory');
        await dir.locator('summary').click();
        await dir.locator('[data-retro-tab="business"]').click();
      }else await page.locator('#tab-control-business').evaluate(el=>el.click());
      await page.locator('#tab-business.on .business-body[aria-busy="false"]').waitFor();
    };
    const desk=page.getByRole('region',{name:'Business control desk'});
    const ledger=desk.locator('.business-ledger');
    const badge=desk.locator('.business-summary > div').first();
    const cash=(n)=>new Intl.NumberFormat('en-US',{maximumFractionDigits:8}).format(n);
    await open('retro');
    assert.equal(await desk.evaluate(el=>getComputedStyle(el).borderTopColor),'rgb(177, 158, 120)');
    const balance=await f.cash(maker);
    await badge.getByText(new RegExp(cash(balance))).waitFor();
    await ledger.locator('summary').press('Enter');
    assert(await ledger.evaluate(el=>el.open));
    await ledger.getByText(/not accounting profit/).waitFor();
    const production=desk.locator('[data-business-section="production"]');
    await production.press('Enter');
    assert(await desk.locator('#business-production').evaluate(el=>el===document.activeElement));
    assert.deepEqual(posts,[]);
    const to=process.env.OMERTA_BUSINESS_CAPTURE;
    if(to){
      await desk.locator('.business-mast').evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
      await page.screenshot({path:to+'-'+width+'.png',animations:'disabled'});
    }
    const path='/v1/market/'+input.listingId+'/buy';
    const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname===path);
    await desk.locator('[data-business-id="'+input.listingId+'"] [data-business-action="buy-input"]').click();
    const reply=await response,body=await reply.json();
    assert.equal(reply.status(),200,JSON.stringify(body));
    assert.equal(body.carId,input.carId);
    assert.equal(await f.cash(maker),balance-input.price);
    await desk.locator('.business-body[aria-busy="false"]').waitFor();
    await badge.getByText(new RegExp(cash(balance-input.price))).waitFor();
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
    const receipt=await f.ok(maker,'GET','/v1/me');
    assert(receipt.character.cars.some(c=>c.id===input.carId));
    assert.deepEqual(posts,[path]);
    await open('classic');
    assert.notEqual(await desk.evaluate(el=>getComputedStyle(el).borderTopColor),'rgb(177, 158, 120)');
    await badge.getByText(new RegExp(cash(balance-input.price))).waitFor();
    assert.deepEqual(posts,[path]);
    assert.deepEqual(errors,[]);
    await context.close();
    console.log('Business console '+width+'px: native cashflow scope, keyboard jump, one native in-game input purchase, delivered custody and updated cash; classic intact.');
  }
}finally{await browser?.close();await f.close();}
