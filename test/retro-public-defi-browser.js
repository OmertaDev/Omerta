import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Disposable fixture only');
const app=await buildServer();
let browser;
try{
  await app.listen({host:'127.0.0.1',port:0});
  const origin='http://127.0.0.1:'+app.server.address().port;
  const executablePath=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','/usr/bin/chromium'].find(p=>p&&fs.existsSync(p));
  assert(executablePath,'Chromium required');
  browser=await chromium.launch({executablePath,headless:true});
  for(const [width,javaScriptEnabled] of [[390,true],[1440,true],[390,false]]){
    const context=await browser.newContext({viewport:{width,height:width===390?844:960},javaScriptEnabled,reducedMotion:'reduce',serviceWorkers:'block'});
    const posts=[],errors=[];
    await context.route('**/*',route=>{
      const r=route.request();
      if(!['GET','HEAD'].includes(r.method()))posts.push(r.url());
      return r.url().startsWith(origin+'/')?route.continue():route.abort();
    });
    const page=await context.newPage();
    page.setDefaultTimeout(9000);
    page.on('pageerror',e=>errors.push(e.message));
    const snapshotResponse=javaScriptEnabled?page.waitForResponse(r=>r.url()===origin+'/v1/defi'):null;
    await page.goto(origin+'/defi');
    const nav=page.getByRole('navigation',{name:'Capital Desk sections'});
    assert.equal(await nav.getByRole('link').count(),javaScriptEnabled?5:1,'Readers can reach the available sections without connecting a wallet');
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    if(javaScriptEnabled){
      assert.equal((await snapshotResponse).status(),404,'Exact candidate keeps the live snapshot route unmounted');
      await page.getByRole('status').filter({hasText:'Live snapshot not published'}).waitFor();
      assert(await page.getByRole('button',{name:'Connect wallet',exact:true}).isDisabled(),'Missing live status does not prompt a wallet connection');
      assert.equal(await page.locator('main [aria-busy=true]').count(),0,'No panel keeps showing a busy spinner after unavailability is known');
      assert.equal(await page.locator('.metric__value').filter({hasText:/^0/}).count(),0,'Unknown values are not displayed as zero reserves');
      if(process.env.OMERTA_DEFI_CAPTURE) await page.screenshot({path:process.env.OMERTA_DEFI_CAPTURE+'-'+width+'.png',animations:'disabled'});
      const next=page.waitForResponse(r=>r.url()===origin+'/v1/defi');
      await page.getByRole('button',{name:'Refresh snapshot'}).press('Enter');
      assert.equal((await next).status(),404);
      await page.getByRole('status').filter({hasText:'Live snapshot not published'}).waitFor();
      assert(await page.getByRole('button',{name:'Connect wallet',exact:true}).isDisabled());
    }else{
      await page.locator('.desk-noscript').waitFor();
      assert.match(await page.locator('.desk-noscript').textContent(),/JavaScript is off/);
      assert.equal(await page.getByRole('button',{name:'Refresh snapshot'}).isVisible(),false);
      assert.equal(await page.locator('main [aria-busy=true]:visible').count(),0,'JS-off readers never see permanent loading states');
    }
    await nav.getByRole('link',{name:'Market terms'}).press('Enter');
    await page.waitForURL(origin+'/defi#market-terms');
    await page.getByRole('heading',{name:'Genesis & market terms'}).waitFor();
    assert.deepEqual(posts,[],'Public lookup does not prepare or send transactions');
    assert.deepEqual(errors,[]);
    await context.close();
    console.log(width+'px JS='+javaScriptEnabled+': published read-only states, no wallet or transaction activity');
  }
}finally{await browser?.close();await app.close()}
