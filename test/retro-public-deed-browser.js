import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Requires a disposable app fixture');
const app=await buildServer();
let browser;
try {
  await app.listen({host:'127.0.0.1',port:0});
  const origin='http://127.0.0.1:'+app.server.address().port;
  const browserPath=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','/usr/bin/chromium'].find(p=>p&&fs.existsSync(p));
  assert(browserPath);
  browser=await chromium.launch({executablePath:browserPath,headless:true});
  for(const [width,javaScriptEnabled] of [[390,true],[1440,true],[390,false]]){
    const context=await browser.newContext({viewport:{width,height:width===390?844:1000},javaScriptEnabled,reducedMotion:'reduce',serviceWorkers:'block'});
    await context.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort());
    const page=await context.newPage(), writes=[], errors=[];
    page.on('request',r=>{if(!['GET','HEAD'].includes(r.method()))writes.push(new URL(r.url()).pathname);});
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(origin+'/sale');
    const a=page.getByRole('link',{name:'How gameplay Deeds work',exact:true});
    await Promise.all([page.waitForURL(origin+'/sale#deed-gameplay'),a.press('Enter')]);
    const guide=page.getByRole('region',{name:'From case file to Deed'});
    await guide.getByRole('heading',{name:'Make level 25'}).waitFor();
    assert.equal(await guide.getByRole('listitem').count(),3);
    await guide.getByText('A gameplay claim does not mint an NFT.',{exact:false}).waitFor();
    assert(await page.locator('#deed-pending').isDisabled());
    assert.equal(await page.locator('#deed-link:visible').count(),0);
    if(javaScriptEnabled) assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
    if(process.env.OMERTA_SALE_CAPTURE&&javaScriptEnabled){
      await guide.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
      await page.screenshot({path:process.env.OMERTA_SALE_CAPTURE+'-'+width+'.png',animations:'disabled'});
    }
    await Promise.all([page.waitForURL(origin+'/#district-atlas'),guide.getByRole('link',{name:'Preview the city districts'}).click()]);
    await page.getByRole('heading',{name:'Get to know your neighborhood.'}).waitFor();
    assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
    await context.close();
    console.log(width+'px JS='+javaScriptEnabled+': public guide and district preview reached without login or writes');
  }
} finally {await browser?.close();await app.close();}
