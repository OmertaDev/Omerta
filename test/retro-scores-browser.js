import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Use disposable score data.');
Object.assign(process.env,{INVITE_MODE:'off',RATE_LIMIT:'off',HEIST_P:'1'});
const executablePath=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium'].find(f=>f&&fs.existsSync(f));
assert(executablePath);
const app=await buildServer();
let browser;
try{
 await app.listen({host:'127.0.0.1',port:0});
 const origin='http://127.0.0.1:'+app.server.address().port;
 const api=async(method,url,token,payload)=>{
   const r=await app.inject({method,url,headers:token?{authorization:'Bearer '+token}:{},payload});
   assert.equal(r.statusCode,200,url+' '+r.body);return r.json();
 };
 const make=async name=>{
   const {token}=await api('POST','/v1/auth/guest');
   await api('POST','/v1/character',token,{name});
   const view=async()=>(await api('GET','/v1/me',token)).character;
   const {id}=await view();
   await app.pool.query("UPDATE characters SET respect=5760,cash=100000,muscle=400,cunning=400,speed=100,loc='docks' WHERE id=$1",[id]);
   return {token,view};
 };
 browser=await chromium.launch({executablePath,headless:true});
 for(const width of [390,1440]){
   const leader=await make('Score Boss '+width), member=await make('Score Hand '+width);
   const board=()=>api('GET','/v1/heists',leader.token);
   const context=await browser.newContext({viewport:{width,height:width===390?844:1000},reducedMotion:'reduce',serviceWorkers:'block'});
   await context.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort());
   await context.addInitScript(token=>{
     localStorage.setItem('omerta_token',token);localStorage.setItem('omerta_tour2','1');localStorage.setItem('omerta_welcomed','1');
   },leader.token);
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
     await dir.locator('[data-retro-tab="scores"]').click();
   };
   await page.goto(origin+'/?ui=retro');
   await open();
   const panel=page.getByRole('region',{name:'Score Operations'});
   await panel.waitFor({timeout:6000});
   await panel.getByText('No crew heist',{exact:true}).waitFor();
   await panel.getByRole('button',{name:'View crew heists',exact:true}).press('Enter');
   assert(await page.locator('#retro-scores-heists').evaluate(el=>el===document.activeElement));
   assert.deepEqual(posts,[]);
   const action=async(button,path)=>{
     const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname===path);
     await button.click();
     const reply=await response, data=await reply.json();
     assert.equal(reply.status(),200,JSON.stringify(data));return data;
   };
   const before=(await leader.view()).cash, catalog=await board(), job=catalog.jobs.find(j=>j.id==='payroll');
   await page.locator('#hj-job').selectOption(job.id);
   const planned=await action(page.locator('#hj-plan'),'/v1/heists/plan');
   assert.equal((await leader.view()).cash,before-job.stake);
   await panel.getByText('1 crew seat open',{exact:true}).waitFor();
   const execute=page.locator('[data-heistdo="execute:'+planned.id+'"]');
   assert(await execute.isDisabled());
   await api('POST','/v1/heists/'+planned.id+'/join',member.token);
   await page.reload();await open();
   await panel.getByText('Crew ready',{exact:true}).waitFor();
   assert(await execute.isEnabled());
   const to=process.env.OMERTA_SCORES_CAPTURE;
   if(to){await panel.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));await page.screenshot({path:to+'-'+width+'.png',animations:'disabled'});}
   const pre=(await leader.view()).cash, path='/v1/heists/'+planned.id+'/execute';
   const result=await action(execute,path);
   assert(result.score);assert.equal((await leader.view()).cash,pre+result.share);
   await panel.getByText('No crew heist',{exact:true}).waitFor();
   assert.equal((await board()).mine,null);
   await panel.getByText('On cooldown',{exact:true}).waitFor();
   await app.pool.query("INSERT INTO character_cargo (character_id,good_id,qty) VALUES ($1,'gin',2) ON CONFLICT (character_id,good_id) DO UPDATE SET qty=2",[(await leader.view()).id]);
   await page.reload();await open();
   await page.locator('#cv-qty0').fill('1');
   const openConvoy=await action(page.locator('#cv-open'),'/v1/convoy');
   assert(openConvoy && (openConvoy.id || openConvoy.convoy || openConvoy.ok));
   await panel.getByText('Loading cargo',{exact:true}).waitFor();
   await page.locator('[data-do="POST /v1/convoy/cancel"]').click();
   await action(page.getByRole('button',{name:'Cancel convoy',exact:true}),'/v1/convoy/cancel');
   await panel.getByText('No active shipment',{exact:true}).waitFor();
   assert.equal((await leader.view()).cargo.gin,2);
   assert.deepEqual(posts,['/v1/heists/plan',path,'/v1/convoy','/v1/convoy/cancel']);assert.deepEqual(errors,[]);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   await page.goto(origin+'/?ui=classic');
   await page.locator('#screen-main').waitFor();
   await page.locator('#tab-control-scores').evaluate(el=>el.click());
   await page.locator('#tab-scores.on #hj-job').waitFor();
   assert.equal(await panel.count(),0);
   await context.close();
   console.log('Score Operations '+width+'px: native plan, stake debit, locked execution, ready crew, exact server settlement, classic intact.');
 }
} finally {await browser?.close();await app.close();}
