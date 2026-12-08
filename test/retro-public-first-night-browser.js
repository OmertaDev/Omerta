import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL, 'Requires a disposable fixture');
const app=await buildServer();
let browser;
try {
  await app.listen({host:'127.0.0.1',port:0});
  const origin='http://127.0.0.1:'+app.server.address().port;
  const path='/guides/getting-started';
  const executablePath=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','/usr/bin/chromium'].find(p=>p&&fs.existsSync(p));
  assert(executablePath,'Chromium required');
  browser=await chromium.launch({executablePath,headless:true});
  for(const [width,javaScriptEnabled] of [[390,true],[1440,true],[390,false]]){
    const context=await browser.newContext({viewport:{width,height:width===390?844:960},javaScriptEnabled,
      reducedMotion:'reduce',serviceWorkers:'block'});
    await context.route('**/*',route=>route.request().url().startsWith(origin+'/')?route.continue():route.abort());
    const page=await context.newPage(), writes=[], errors=[];
    page.on('request',r=>{if(!['GET','HEAD'].includes(r.method()))writes.push(r.url());});
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(origin+path);
    await page.getByRole('heading',{name:'First night in Omertà'}).waitFor();
    const field=page.getByRole('navigation',{name:'Beginner guide contents'});
    assert.equal(await field.getByRole('link').count(),5);
    if(javaScriptEnabled){
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      if(process.env.OMERTA_FIRST_NIGHT_CAPTURE) await page.screenshot({path:process.env.OMERTA_FIRST_NIGHT_CAPTURE+'-'+width+'.png',animations:'disabled'});
    }
    await field.getByRole('link',{name:'Take your first job'}).press('Enter');
    await page.waitForURL(origin+path+'#first-job');
    const job=page.getByRole('list',{name:'The first manual Streets job'});
    assert.equal(await job.getByRole('listitem').count(),3);
    await job.getByText('Level 35+ scores open a required lock challenge.',{exact:false}).waitFor();
    await job.getByText('The job can still fail.',{exact:false}).waitFor();
    const core=page.locator('#first-job').getByRole('link',{name:'Read the core loop',exact:false});
    await core.click();
    await page.waitForURL(origin+'/wiki#coreloop');
    await page.locator('#coreloop h2').waitFor();
    await page.goBack();
    await page.locator('.intake').getByRole('link',{name:'Enter the city',exact:true}).click();
    await page.waitForURL(origin+'/#enter-city');
    if(javaScriptEnabled) await page.locator('#enter-city #btn-guest').waitFor({timeout:8000});
    assert.deepEqual(writes,[]);
    assert.deepEqual(errors,[]);
    await context.close();
    console.log(width+'px JS='+javaScriptEnabled+': public first job, Codex and guest entry links pass');
  }
} finally { await browser?.close(); await app.close(); }
