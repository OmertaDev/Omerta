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
    const context=await browser.newContext({viewport:{width,height:width===390?844:960},javaScriptEnabled,reducedMotion:'reduce',serviceWorkers:'block',acceptDownloads:true});
    const writes=[],errors=[];
    await context.route('**/*',route=>{
      const req=route.request();
      if(!['GET','HEAD'].includes(req.method()))writes.push(req.url());
      return req.url().startsWith(origin+'/')?route.continue():route.abort();
    });
    const page=await context.newPage();
    page.setDefaultTimeout(9000);
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(origin+'/fee-flows');
    const heading=page.getByRole('heading',{name:'Where the fees go'});
    await heading.waitFor();
    const disclosures=page.getByRole('group',{name:'Market policy and genesis terms'});
    assert(await disclosures.isVisible(),'Planned market terms remain visible as a disclosure');
    assert.equal(await disclosures.getAttribute('open'),null);
    await disclosures.locator('summary').press('Enter');
    await disclosures.getByRole('link',{name:'the full terms and native-clock timing'}).waitFor();
    await disclosures.locator('summary').press('Enter');
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    if(!javaScriptEnabled){
      assert.equal(await page.getByRole('button',{name:'Export JSON'}).isVisible(),false,'No JavaScript means no nonworking form controls');
      await page.locator('.sandbox-noscript a').click();
      await page.waitForURL(origin+'/defi');
    }else{
      await page.getByRole('status').getByText(/all balanced to 10,000/).waitFor();
      if(process.env.OMERTA_FEE_CAPTURE)await page.screenshot({path:process.env.OMERTA_FEE_CAPTURE+'-'+width+'.png',animations:'disabled'});
      await page.getByRole('navigation',{name:'Sandbox sections'}).getByRole('link',{name:'Edit allocations'}).press('Enter');
      await page.waitForURL(origin+'/fee-flows#allocation-editor');
      const first=page.getByRole('spinbutton',{name:'Basis points for Character creation mint, slice 1'});
      await first.fill('9000');
      await page.getByRole('status').getByText(/does not total 10,000 bps/).waitFor();
      await page.reload();
      assert.equal(await first.inputValue(),'9000');
      const download=page.waitForEvent('download');
      await page.getByRole('button',{name:'Export JSON'}).click();
      assert.equal((await download).suggestedFilename(),'fee-structure.json');
      const dialog=page.getByRole('dialog');
      const exported=JSON.parse(await dialog.getByRole('textbox',{name:'Fee structure JSON'}).inputValue());
      assert.equal(exported.schema,'omerta.fee-structure.v1');
      assert.equal(exported.sources.find(src=>src.id==='mint').splits[0].bps,9000);
      await dialog.getByRole('button',{name:'Done'}).press('Enter');
      const reset=page.getByRole('button',{name:'Reset scenario'});
      page.once('dialog',d=>d.dismiss());
      await reset.click();
      assert.equal(await first.inputValue(),'9000');
      page.once('dialog',d=>d.accept());
      await reset.click();
      assert.equal(await first.inputValue(),'10000');
    }
    assert.deepEqual(writes,[]);
    assert.deepEqual(errors,[]);
    await context.close();
    console.log(width+'px JS='+javaScriptEnabled+': policy in reach and local-only sandbox behavior verified');
  }
}finally{await browser?.close();await app.close()}
