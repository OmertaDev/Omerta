import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Use disposable in-game fronts.');
Object.assign(process.env,{INVITE_MODE:'off',RATE_LIMIT:'off',BUSINESS_RAID_P:'0'});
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
    await api('POST','/v1/character',token,{name:'Front Test '+width});
    const player=async()=>(await api('GET','/v1/me',token)).character;
    const {id}=await player();
    await app.pool.query("UPDATE characters SET respect=625000,cash=2000000,loc='docks',heat=0 WHERE id=$1",[id]);
    const front=await api('POST','/v1/business/laundromat/buy',token);
    const read=async()=>(await api('GET','/v1/business',token)).businesses.find(b=>b.id===front.id);
    const prior=new Date(Date.now()-48*3600000);
    await app.pool.query('UPDATE businesses SET last_collect_at=$2,upkeep_at=$3 WHERE id=$1',[front.id,prior,prior]);
    const context=await browser.newContext({viewport:{width,height:width===390?844:1000},reducedMotion:'reduce',serviceWorkers:'block'});
    await context.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort());
    await context.addInitScript(token=>{
      localStorage.setItem('omerta_token',token);localStorage.setItem('omerta_tour2','1');localStorage.setItem('omerta_welcomed','1');
    },token);
    const page=await context.newPage(),errors=[],posts=[];
    page.setDefaultTimeout(12000);
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',r=>{if(r.method()==='POST')posts.push(new URL(r.url()).pathname);});
    const open=async()=>{
      const dir=page.locator('#retro-city-directory');
      await dir.locator('summary').waitFor();
      const modal=page.locator('.modal-bg[data-managed-dialog]:visible').first();
      if(await modal.count()){await page.keyboard.press('Escape');await modal.waitFor({state:'hidden'});}
      await dir.locator('summary').click();
      await dir.locator('[data-retro-tab="empire"]').click();
    };
    const wire=[];
    page.on('response',async r=>{if(r.request().method()==='GET'&&r.status()===200&&new URL(r.url()).pathname==='/v1/business'){try{wire.push((await r.json()).businesses.find(b=>b.id===front.id));}catch{}}});
    await page.goto(origin+'/?ui=retro');
    await open();
    const panel=page.getByRole('region',{name:'Front Office'});
    await panel.waitFor({timeout:6000});
    const before=await read();
    assert(before.pending>0&&before.upkeepOwed>0);
    const money=n=>'$'+Math.floor(n).toLocaleString('en-US');
    const compare=(id,n)=>panel.locator('[data-retro-empire-'+id+']').getByText(money(n),{exact:true}).waitFor();
    await compare('pending',before.pending);
    const shownOwed=await panel.locator('[data-retro-empire-upkeep]').innerText();
    assert(wire.some(b=>b&&money(b.upkeepOwed)===shownOwed),'Posted upkeep must match the exact native response used for this view.');
    await compare('rate',before.incomePerHr);
    await panel.getByRole('button',{name:'View fronts',exact:true}).press('Enter');
    assert(await page.locator('#retro-empire-fronts').evaluate(el=>el===document.activeElement));
    assert.deepEqual(posts,[]);
    const to=process.env.OMERTA_EMPIRE_CAPTURE;
    if(to){await panel.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));await page.screenshot({path:to+'-'+width+'.png',animations:'disabled'});}
    const cash=(await player()).cash;
    const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/v1/business/collect');
    await page.locator('#tab-empire [data-do="POST /v1/business/collect"]').click();
    const reply=await response, receipt=await reply.json();
    assert.equal(reply.status(),200,JSON.stringify(receipt));
    assert(receipt.collected>0);
    assert((await player()).cash>cash);
    await page.waitForFunction(()=>Number(document.querySelector('[data-retro-empire-pending]')?.textContent.replace(/[^0-9]/g,''))<50 && !!document.querySelector('[data-retro-empire-pending]'));
    await page.reload();
    await open();
    await panel.waitFor();
    assert(Number((await panel.locator('[data-retro-empire-pending]').innerText()).replace(/[^0-9]/g,''))<100);
    assert.deepEqual(posts,['/v1/business/collect']);
    assert.deepEqual(errors,[]);
    await page.goto(origin+'/?ui=classic');
    await page.locator('#screen-main').waitFor();
    await page.locator('#tab-control-empire').evaluate(el=>el.click());
    await page.locator('#tab-empire.on [data-do="POST /v1/business/collect"]').waitFor();
    assert.equal(await panel.count(),0);
    await context.close();
    console.log('Front Office '+width+'px: exact pending cash, upkeep and hourly rate, read-only jump, single native collect and reload.');
  }
} finally { await browser?.close(); await app.close(); }
