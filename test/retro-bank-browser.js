import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL, 'Use disposable in-game cash.');
process.env.INVITE_MODE='off';
process.env.RATE_LIMIT='off';
const executablePath=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium'].find(file=>file&&fs.existsSync(file));
assert(executablePath);
const app=await buildServer();
let browser;
try {
  await app.listen({host:'127.0.0.1',port:0});
  const origin='http://127.0.0.1:'+app.server.address().port;
  const api=async(method,url,token,payload)=>{
    const r=await app.inject({method,url,headers:token?{authorization:'Bearer '+token}:{},payload});
    assert.equal(r.statusCode,200,url);
    return r.json();
  };
  browser=await chromium.launch({executablePath,headless:true});
  for(const width of [390,1440]){
    const {token}=await api('POST','/v1/auth/guest');
    await api('POST','/v1/character',token,{name:'Bank Test '+width});
    const me=async()=>(await api('GET','/v1/me',token)).character;
    const {id}=await me();
    await app.pool.query('UPDATE characters SET cash=1000, bank=25, bank_intransit=0, bank_intransit_at=NULL WHERE id=$1',[id]);
    const context=await browser.newContext({viewport:{width,height:width===390?844:1000},reducedMotion:'reduce',serviceWorkers:'block'});
    await context.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort());
    await context.addInitScript(token=>{
      localStorage.setItem('omerta_token',token);localStorage.setItem('omerta_tour2','1');localStorage.setItem('omerta_welcomed','1');
    },token);
    const page=await context.newPage(),errors=[],posts=[];
    page.setDefaultTimeout(12000);
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',r=>{ if(r.method()==='POST') posts.push(new URL(r.url()).pathname); });
    await page.goto(origin+'/?ui=retro');
    const openStreets=async()=>{
      const dir=page.locator('#retro-city-directory');
      await dir.locator('summary').click();
      await dir.locator('[data-retro-tab="streets"]').click();
      await page.locator('#tab-streets.on').waitFor({state:'attached'});
    };
    await openStreets();
    const panel=page.getByRole('region',{name:'The Bank'});
    await panel.waitFor({timeout:6000});
    const check=async()=>{
      const c=await me();
      for(const [key,expected] of [['cash',c.cash],['bank',c.bank],['cleared',c.bank-c.bankInTransit],['transit',c.bankInTransit]]){
        const node=panel.locator('[data-retro-bank-'+key+']');
        await node.getByText('$'+expected.toLocaleString('en-US'),{exact:true}).waitFor();
      }
      return c;
    };
    const amount=page.locator('#bank-amt');
    await page.getByRole('button',{name:'Bank Counter',exact:true}).press('Enter');
    assert(await amount.evaluate(e=>e===document.activeElement),'Bank shortcut focuses the original amount field.');
    assert(!posts.length,'Opening the bank never submits a move.');
    await check();
    const bank=async(dir,value,code)=>{
      const path='/v1/bank/'+dir;
      const prior=posts.filter(p=>p===path).length;
      await amount.fill(String(value));
      const done=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname===path);
      await page.locator(dir==='deposit'?'#bank-dep':'#bank-wd').click();
      const response=await done;
      const receipt=await response.json();
      assert.equal(response.status(),code,dir+' '+JSON.stringify(receipt));
      assert.equal(posts.filter(p=>p===path).length,prior+1);
      return receipt;
    };
    const deposited=await bank('deposit',100,200);
    assert.equal(deposited.banked,100);assert.equal(deposited.intransit,100);assert(deposited.clearSeconds>0);
    assert.equal((await check()).cash,900);
    await panel.getByText(/Lootable until it clears/).waitFor();
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
    const to=process.env.OMERTA_BANK_CAPTURE;
    if(to) {
      await amount.focus();
      await panel.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
      if(width===390) assert(await page.locator('#ux-action-pocket').isHidden(),'Bank focus frees the viewport from the job tray.');
      await panel.screenshot({path:to+'-'+width+'.png',animations:'disabled'});
    }
    const withdrawn=await bank('withdraw',80,200);
    assert.equal(withdrawn.withdrew,80);assert.equal(withdrawn.bank,45);
    const after=await check();
    assert.equal(after.cash,980);assert.equal(after.bankInTransit,45);
    const refusal=await bank('withdraw',46,400);
    assert.equal(refusal.error,'bank');
    assert.equal((await check()).cash,980);
    await page.reload({waitUntil:'networkidle'});
    if(!await page.locator('#tab-streets.on').count()) await openStreets();
    const reloaded=await check();
    assert.equal(reloaded.bank,45);
    await app.pool.query('UPDATE characters SET bank_intransit_at=$2 WHERE id=$1',[id,new Date(Date.now()-86400000)]);
    await page.reload({waitUntil:'networkidle'});
    if(!await page.locator('#tab-streets.on').count()) await openStreets();
    await panel.getByText('No cash in transit.').waitFor();
    const cleared=await check();
    assert.equal(cleared.bank,45);assert.equal(cleared.bankInTransit,0);
    assert.deepEqual(posts,['/v1/bank/deposit','/v1/bank/withdraw','/v1/bank/withdraw']);
    assert.deepEqual(errors,[]);
    await page.goto(origin+'/?ui=classic');
    await page.locator('html:not([data-omerta-skin="retro"])').waitFor({state:'attached'});
    assert.equal(await page.locator('.retro-bank-counter').count(),0);
    await context.close();
    console.log('Bank Counter '+width+'px: deposit, lootable transit, withdrawal including transit, overdraw refusal and reload.');
  }
} finally { if(browser) await browser.close(); await app.close(); }
