import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Use disposable protection data.');
Object.assign(process.env,{INVITE_MODE:'off',RATE_LIMIT:'off'});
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
   await api('POST','/v1/character',token,{name:'Defense Test '+width});
   const actor=async()=>(await api('GET','/v1/me',token)).character;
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
   const act=async(btn,path)=>{
     const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname===path);
     await btn.press('Enter');const reply=await response,body=await reply.json();
     assert.equal(reply.status(),200,JSON.stringify(body));return body;
   };
   const {id}=await actor();await app.pool.query('UPDATE characters SET cash=1000000 WHERE id=$1',[id]);
   await page.goto(origin+'/?ui=retro');await open('pvp');
   const panel=page.getByRole('region',{name:'Protection Board'}),before=await actor();
   const fmt=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:0});
   await panel.getByText(fmt.format(before.safehouseCost)+' game cash',{exact:true}).waitFor();
   await panel.getByRole('button',{name:'View defenses'}).press('Enter');
   assert.equal(await page.evaluate(()=>document.activeElement?.id),'retro-pvp-defense');
   assert.deepEqual(posts,[]);
   const button=page.locator('[data-do="POST /v1/safehouse"]');
   const got=await act(button,'/v1/safehouse');
   assert.equal(got.cost,before.safehouseCost);
   const settled=await actor();assert.equal(settled.cash,before.cash-got.cost);
   assert(settled.safeSeconds>0);
   await page.reload();await open('pvp');
   await panel.getByText('In shelter',{exact:true}).waitFor();assert.equal(await button.count(),0);
   const response=await app.inject({method:'POST',url:'/v1/bank/deposit',headers:{authorization:'Bearer '+token},payload:{amount:100}});
   assert(response.statusCode>=400);
   assert.equal(response.json().error,'safe');
   assert.equal((await actor()).cash,settled.cash);
   assert.deepEqual(posts,['/v1/safehouse']);assert.deepEqual(errors,[]);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   if(process.env.OMERTA_PROTECT_CAPTURE){
     await panel.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
     await page.screenshot({path:process.env.OMERTA_PROTECT_CAPTURE+'-'+width+'.png',animations:'disabled'});
   }
   await page.goto(origin+'/?ui=classic');
   await page.locator('#tab-control-pvp').evaluate(el=>el.click());
   await page.locator('#tab-pvp.on #bg-offer').waitFor();assert.equal(await panel.count(),0);
   await context.close();
   console.log(width+'px: read-only defenses jump, exact shelter price, no duplicate, persistent status, deposits blocked, classic intact');
 }
} finally {await browser?.close();await app.close();}
