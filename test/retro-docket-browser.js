import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Use disposable docket data.');
Object.assign(process.env,{INVITE_MODE:'off',RATE_LIMIT:'off',PEN_YARD_EVENT:'quiet'});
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
 browser=await chromium.launch({executablePath,headless:true});
 for(const width of [390,1440]){
   const {token}=await api('POST','/v1/auth/guest');
   await api('POST','/v1/character',token,{name:'Docket Test '+width});
   const actor=async()=>(await api('GET','/v1/me',token)).character;
   const {id}=await actor();
   await app.pool.query('UPDATE characters SET cash=1000000,energy=100 WHERE id=$1',[id]);
   const context=await browser.newContext({viewport:{width,height:width===390?844:1000},reducedMotion:'reduce',serviceWorkers:'block'});
   await context.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort());
   await context.addInitScript(token=>{
     localStorage.setItem('omerta_token',token);localStorage.setItem('omerta_tour2','1');localStorage.setItem('omerta_welcomed','1');
   },token);
   const page=await context.newPage(),errors=[],posts=[];
   page.setDefaultTimeout(12000);
   page.on('pageerror',e=>errors.push(e.message));
   page.on('request',r=>{if(r.method()==='POST')posts.push(new URL(r.url()).pathname);});
   const open=async id=>{
     const dir=page.locator('#retro-city-directory');
     await dir.locator('summary').waitFor();
     const modal=page.locator('.modal-bg[data-managed-dialog]:visible').first();
     if(await modal.count()){await page.keyboard.press('Escape');await modal.waitFor({state:'hidden'});}
     await dir.locator('summary').click();
     await dir.locator('[data-retro-tab="'+id+'"]').click();
   };
   await page.goto(origin+'/?ui=retro');
   await open('law');
   const law=page.getByRole('region',{name:'Case Docket'}),pen=page.getByRole('region',{name:'Pen Intake'});
   await law.waitFor({timeout:6000});
   const docket=await api('GET','/v1/law',token);
   assert.equal(await law.locator('[data-retro-law-stage]').innerText(),docket.stage);
   assert.equal(await law.getByRole('meter').getAttribute('value'),String(docket.exposure));
   await law.getByRole('button',{name:'View counsel',exact:true}).press('Enter');
   assert(await page.locator('#retro-law-counsel').evaluate(el=>el===document.activeElement));
   assert.deepEqual(posts,[]);
   const act=async(button,path)=>{
     const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname===path);
     await button.click();
     const reply=await response,body=await reply.json();assert.equal(reply.status(),200,JSON.stringify(body));return body;
   };
   const cash=(await actor()).cash;
   await act(page.locator('[data-do="POST /v1/law/retainer"]'),'/v1/law/retainer');
   await law.getByText('On retainer',{exact:true}).waitFor();
   assert.equal((await actor()).cash,cash-docket.retainer.cost);
   await open('pen');
   await pen.getByText('Outside custody',{exact:true}).waitFor();
   assert.equal(await page.locator('[data-do="POST /v1/pen/work"]').count(),0);
   await page.waitForLoadState('networkidle');
   await app.pool.query('UPDATE characters SET jail_until=$2 WHERE id=$1',[id,new Date(Date.now()+1800000)]);
   await page.reload();
   await page.locator('#tab-pen.on').waitFor({state:'attached'});
   const modal=page.locator('.modal-bg[data-managed-dialog]:visible').first();
   if(await modal.count()){await page.keyboard.press('Escape');await modal.waitFor({state:'hidden'});}
   await pen.getByText('In custody',{exact:true}).waitFor();
   const insideText=await page.locator('#tab-pen h2',{hasText:'The Yard'}).first().innerText();
   assert.match(insideText,/INSIDE — \S+ left/, 'Pen countdown must render immediately without blank gap');
   await pen.getByRole('button',{name:'View yard work',exact:true}).press('Enter');
   assert.equal(await page.evaluate(()=>document.activeElement?.id),'retro-pen-work');
   const before=await api('GET','/v1/pen',token),pcash=(await actor()).cash;
   const worked=await act(page.locator('[data-do="POST /v1/pen/work"]'),'/v1/pen/work');
   assert(worked.sentenceSeconds<before.sentenceSeconds);
   assert.equal((await actor()).cash,pcash+worked.pay);
   await pen.getByText('In custody',{exact:true}).waitFor();
   await page.waitForFunction(seconds=>{
     const el=document.querySelector('.retro-pen-intake time');
     return el && Number(el.dataset.sentenceSeconds)<=seconds+1;
   },worked.sentenceSeconds);
   assert.deepEqual(posts,['/v1/law/retainer','/v1/pen/work']);assert.deepEqual(errors,[]);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   const to=process.env.OMERTA_DOCKET_CAPTURE;
   if(to){await pen.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));await page.screenshot({path:to+'-pen-'+width+'.png',animations:'disabled'});}
   await open('law');
   await law.getByText('On retainer',{exact:true}).waitFor();
   if(to){await law.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));await page.screenshot({path:to+'-law-'+width+'.png',animations:'disabled'});}
   await page.waitForLoadState('networkidle');
   await app.pool.query('UPDATE characters SET jail_until=NULL,heat_exposure=$2,indicted_at=now() WHERE id=$1',[id,docket.thresholds.indict]);
   await page.reload();
   await open('law');
   await law.getByText('indicted',{exact:true}).waitFor();
   await page.locator('#tab-law').getByText('UNDER INDICTMENT',{exact:true}).waitFor();
   assert.equal(await page.locator('[data-do="POST /v1/law/plea"]').count(),1);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   await page.goto(origin+'/?ui=classic');
   await page.locator('#screen-main').waitFor();
   await page.locator('#tab-control-law').evaluate(el=>el.click());
   await page.locator('#tab-law.on #flip-target').waitFor();
   assert.equal(await law.count(),0);
   await context.close();
   console.log('Law and Pen '+width+'px: canonical exposure, exact retainer debit, outside/inside custody, paid yard-work and shortened sentence, classic intact.');
 }
} finally {await browser?.close();await app.close();}
