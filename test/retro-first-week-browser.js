import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL, 'Use an isolated first-session fixture.');
process.env.INVITE_MODE='off'; process.env.RATE_LIMIT='off';
const executablePath=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium'].find(x=>x&&fs.existsSync(x));
assert(executablePath,'No local Chromium available.');
const app=await buildServer();
let browser;
try {
  await app.listen({host:'127.0.0.1',port:0});
  const origin='http://127.0.0.1:'+app.server.address().port;
  browser=await chromium.launch({executablePath,headless:true});
  for(const width of [390,1440]) {
    const context=await browser.newContext({viewport:{width,height:width===390?844:1000},reducedMotion:'reduce',serviceWorkers:'block'});
    await context.route('**/*',route=>route.request().url().startsWith(origin+'/')?route.continue():route.abort());

    // Rehearse a winning branch explicitly on desktop without seeding character state.
    if (width===1440) await context.route('**/v1/crimes/*',async route=>{
      if (route.request().method()!=='POST') return route.fallback();
      const random=Math.random;
      try { Math.random=()=>.001; await route.fulfill({response:await route.fetch()}); }
      finally { Math.random=random; }
    });

    const page=await context.newPage(),errors=[],posts=[];
    page.setDefaultTimeout(12000);
    page.on('pageerror',err=>errors.push(err.message));
    page.on('request',req=>{if(req.method()==='POST') posts.push(new URL(req.url()).pathname);});
    await page.goto(origin+'/?ui=retro');
    assert.equal(await page.evaluate(()=>localStorage.getItem('omerta_token')),null);
    await page.locator('#btn-guest').click();
    await page.locator('#new-name').fill('First Page '+width);
    await page.locator('#btn-create').click();
    const week=page.getByRole('region',{name:'Make Your Bones',exact:true});
    await week.waitFor();
    assert.equal(await page.locator('#welcome').isVisible(),false,'First session must not start with a required tour.');
    const next=week.locator('.start-next-card');
    await next.getByText('First job',{exact:false}).first().waitFor();
    assert.equal(await week.getByRole('progressbar',{name:'First-week progress'}).count(),1);
    assert.equal(await week.getAttribute('data-retro-first-week'),'dossier','Retro first-week dossier is integrated.');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
    const display=process.env.OMERTA_FIRST_WEEK_CAPTURE;
    if(display) await page.screenshot({path:display+'-'+width+'.png',animations:'disabled'});
    await next.locator('[data-obgo]').click();
    await page.locator('#tab-streets.on .noir-job-card .prime:enabled').first().waitFor();
    await page.locator('#tab-streets.on .noir-job-card .prime:enabled').first().click();
    const lock=page.locator('dialog.crime-minigame');
    const begin=lock.locator('[data-crime-begin]');
    await begin.waitFor();
    assert.equal(posts.filter(p=>p.startsWith('/v1/crimes/')).length,0,'Opening the job cannot submit it.');
    const settled=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname.startsWith('/v1/crimes/'));
    for(let round=0;round<3;round++){
      await begin.waitFor();
      const values=await lock.locator('[data-crime-sequence] [data-crime-value]').evaluateAll(nodes=>nodes.map(n=>Number(n.dataset.crimeValue)));
      assert(values.length);
      await begin.click();
      for(const value of values) await lock.locator('[data-crime-pad="'+value+'"]').click();
    }
    const receipt=await settled;
    assert.equal(receipt.status(),200);
    const result=await receipt.json();
    assert.equal(result.minigame.completed,true);
    assert.equal(result.minigame.mistakes,0);
    assert.equal(typeof result.success,'boolean','A recorded job result is independent from winning.');
    assert.equal(posts.filter(p=>p.startsWith('/v1/crimes/')).length,1);

    await lock.waitFor({state:'hidden'});
    const bearer=await page.evaluate(()=>localStorage.getItem('omerta_token'));
    assert(bearer);
    const board=async()=> (await app.inject({method:'GET',url:'/v1/onboard',headers:{authorization:'Bearer '+bearer}})).json();
    const firstTask=(await board()).tasks.find(task=>task.id==='ob_crime');
    assert(firstTask&&!firstTask.claimed,'A recorded result never claims the reward automatically.');
    if(width===1440) assert.equal(result.success,true,'The controlled winning branch must materialize.');
    let claimed=false;
    if(result.success){
      assert.equal(firstTask.ready,true);
      const directory=page.locator('#retro-city-directory');
      await directory.locator('summary').press('Enter');
      await directory.locator('[data-retro-tab="start"]').press('Enter');
      const reward=week.locator('.start-next-card [data-obclaim="ob_crime"]');
      await reward.waitFor();
      const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/v1/onboard/ob_crime/claim');
      await reward.click();
      assert.equal((await response).status(),200);
      assert.equal((await board()).tasks.find(task=>task.id==='ob_crime').claimed,true);
      await page.reload();
      await week.getByRole('progressbar',{name:'First-week progress'}).waitFor();
      assert.equal(await week.getByRole('progressbar',{name:'First-week progress'}).getAttribute('value'),'1');
      claimed=true;
    }

    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({width,guest:true,jobReached:true,jobRecorded:true,won:result.success,claimed,controlledWin:width===1440}));
    await context.close();
  }
} finally { if(browser) await browser.close(); await app.close(); }

