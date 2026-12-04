import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Disposable fixture only');
process.env.INVITE_MODE='off'; process.env.RATE_LIMIT='off';
const app=await buildServer();
let browser;
try {
  await app.listen({host:'127.0.0.1',port:0});
  const origin='http://127.0.0.1:'+app.server.address().port;
  const executablePath=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','/usr/bin/chromium'].find(p=>p&&fs.existsSync(p));
  assert(executablePath,'Chromium required');
  browser=await chromium.launch({executablePath,headless:true});
  const account=(await app.inject({method:'POST',url:'/v1/auth/guest'})).json();
  assert(account.token);
  const agent=(await app.inject({method:'POST',url:'/v1/auth/agent-key',headers:{authorization:'Bearer '+account.token}})).json();
  assert(agent.token);
  const made=await app.inject({method:'POST',url:'/v1/character',headers:{authorization:'Bearer '+agent.token},payload:{name:'Fixture Runner'}});
  assert(made.statusCode>=200&&made.statusCode<300,made.body);
  const snapshot=(await app.inject({method:'GET',url:'/v1/arena'})).json();
  const fixture=snapshot.leaderboard.find(row=>row.name==='Fixture Runner');
  assert.equal(typeof fixture?.wealthBand,'string');
  assert.equal(fixture.netWorth,undefined);
  for(const [width,javaScriptEnabled] of [[390,true],[1440,true],[390,false]]){
    const context=await browser.newContext({viewport:{width,height:width===390?844:960},javaScriptEnabled,
      reducedMotion:'reduce',serviceWorkers:'block'});
    const page=await context.newPage();
    page.setDefaultTimeout(9000);
    const writes=[],errors=[];
    let fail=false,requests=0;
    await context.route('**/*',route=>{
      const url=route.request().url();
      if(!url.startsWith(origin+'/')) return route.abort();
      if(new URL(url).pathname==='/v1/arena'){
        ++requests;
        assert(!route.request().headers().authorization);
        if(fail) return route.fulfill({status:503,body:'Unavailable in local retry test'});
      }
      return route.continue();
    });
    page.on('request',r=>{if(!['GET','HEAD'].includes(r.method()))writes.push(r.url());});
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(origin+'/arena');
    await page.getByRole('heading',{name:'The Arena',exact:true}).waitFor();
    if(javaScriptEnabled){
      const row=page.locator('#board tbody tr').filter({hasText:'Fixture Runner'});
      assert.equal(await row.locator('[data-label="Net worth"]').textContent(),fixture.wealthBand);
      await page.getByRole('status').filter({hasText:'Snapshot read at'}).waitFor();
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      if(process.env.OMERTA_ARENA_CAPTURE) await page.screenshot({path:process.env.OMERTA_ARENA_CAPTURE+'-'+width+'.png',animations:'disabled'});
      fail=true;
      await page.getByRole('button',{name:'Refresh board'}).click();
      await page.getByText('The board could not refresh.',{exact:false}).waitFor();
      await page.getByRole('status').filter({hasText:'Showing the snapshot from'}).waitFor();
      assert(await row.isVisible(),'Do not discard the last verified snapshot on a refresh failure');
      fail=false;
      await page.getByRole('button',{name:'Try again'}).press('Enter');
      await page.getByRole('status').filter({hasText:'Snapshot read at'}).waitFor();
      assert.equal(await page.locator('#retry-board').count(),0);
      assert.equal(requests,3);
    }else{
      await page.getByText('Interactive rankings are unavailable without JavaScript.',{exact:false}).waitFor();
      assert.equal(await page.getByRole('button',{name:'Refresh board'}).count(),0);
      assert.equal(requests,0);
      await page.locator('#links a[href="/v1/arena"]').click();
      await page.waitForURL(origin+'/v1/arena');
    }
    assert.deepEqual(writes,[]);
    assert.deepEqual(errors,[]);
    await context.close();
    console.log(width+'px JS='+javaScriptEnabled+': signed-out Arena snapshot and banded data verified');
  }
}finally{ await browser?.close(); await app.close(); }
