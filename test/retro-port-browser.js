import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Use the disposable local Port fixture.');
Object.assign(process.env,{INVITE_MODE:'off',RATE_LIMIT:'off',PORT_RUN_MS:'0',PORT_INTERDICT_P:'0'});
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
    await api('POST','/v1/character',token,{name:'Dock Captain '+width});
    const player=async()=>(await api('GET','/v1/me',token)).character;
    const {id}=await player();
    await app.pool.query("UPDATE characters SET respect=15000,cash=6000000,loc='docks' WHERE id=$1",[id]);
    const start=await api('POST','/v1/port/boat/cutter',token);
    const boat=start.boat.id;
    const read=()=>api('GET','/v1/port',token);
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
      await dir.locator('[data-retro-tab="port"]').click();
    };
    await page.goto(origin+'/?ui=retro');
    await open();
    const panel=page.getByRole('region',{name:'Harbor Control'});
    await panel.waitFor({timeout:6000});
    await panel.getByText('At the docks',{exact:true}).waitFor();
    const count=(id,value)=>panel.locator('[data-retro-port-'+id+']').getByText(value,{exact:true}).waitFor();
    await count('docked','1');
    await panel.getByRole('button',{name:'View fleet',exact:true}).press('Enter');
    assert(await page.locator('#retro-port-fleet').evaluate(el=>el===document.activeElement));
    assert.deepEqual(posts,[]);
    const action=async(button,path)=>{
      const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname===path);
      await button.click();
      const reply=await response,body=await reply.json();
      assert.equal(reply.status(),200,JSON.stringify(body));
      return body;
    };
    const before=await read(), balance=(await player()).cash;
    const route=before.routes.find(r=>r.id==='openwater');
    const select=page.locator('.pt-route[data-for="'+boat+'"]');
    await select.selectOption(route.id);
    const runPath='/v1/port/run/'+boat;
    const launched=await action(page.locator('[data-run="'+boat+'"]'),runPath);
    assert.equal((await player()).cash,balance-launched.hold*route.buy);
    await count('arrived','1');
    assert.equal((await read()).fleet.find(f=>f.id===boat).status,'arrived');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
    const to=process.env.OMERTA_PORT_CAPTURE;
    if(to){await panel.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));await page.screenshot({path:to+'-'+width+'.png',animations:'disabled'});}
    const collectPath='/v1/port/collect/'+boat, afterRun=(await player()).cash;
    const collected=await action(page.locator('[data-collect="'+boat+'"]'),collectPath);
    assert.equal(collected.interdicted,false);
    assert.equal((await player()).cash,afterRun+collected.landed);
    await count('docked','1');
    await count('arrived','0');
    await page.waitForLoadState('networkidle');
    await app.pool.query("UPDATE characters SET loc='neon' WHERE id=$1",[id]);
    await page.reload();
    await open();
    await panel.getByText('Away from the docks',{exact:true}).waitFor();
    assert(await page.locator('[data-run="'+boat+'"]').isDisabled());
    assert.deepEqual(posts,[runPath,collectPath]);
    assert.deepEqual(errors,[]);
    await page.goto(origin+'/?ui=classic');
    await page.locator('#screen-main').waitFor();
    await page.locator('#tab-control-port').evaluate(el=>el.click());
    await page.locator('#tab-port.on [data-buy="cutter"]').waitFor();
    assert.equal(await panel.count(),0);
    await context.close();
    console.log('Harbor Control '+width+'px: native run, arrival, collection, exact game cash, dock restriction and classic rollback.');
  }
} finally { await browser?.close(); await app.close(); }
