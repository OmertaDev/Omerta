import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Use disposable field journal data.');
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
   await api('POST','/v1/character',token,{name:'Field Journal Test '+width});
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
   const {id}=await actor();
   await app.pool.query("UPDATE characters SET loc='foundry',respect=10000,cash=10000 WHERE id=$1",[id]);
   await page.goto(origin+'/?ui=retro',{waitUntil:'networkidle'});await open('fieldwork');
   const field=page.locator('#tab-fieldwork .world-fieldwork');
   const journal=field.getByRole('button',{name:'Journal',exact:true});
   await field.getByRole('heading',{name:'Your inventory'}).waitFor();
   await field.locator('[data-fieldwork-refresh]:not([disabled])').waitFor();
   assert.notEqual(await field.evaluate(x=>getComputedStyle(x).getPropertyValue('--journal-lamp').trim()),'');
   await journal.press('Enter');await field.getByRole('heading',{name:'Your journal'}).waitFor();
   const card=field.locator('[data-fieldwork-case="belladonna-demo"]');
   const start=card.locator('[data-fieldwork-action]:not([disabled])').first();
   await start.waitFor();
   assert.deepEqual(posts,[]);
   async function commit(button) {
     const pending=page.waitForResponse(r=>r.request().method()==='POST' && new URL(r.url()).pathname.startsWith('/v1/worldgraph/'));
     await button.press('Enter');
     const confirm=field.locator('[data-fieldwork-confirm]');
     if(await confirm.count())await confirm.press('Enter');
     const response=await pending; assert.equal(response.status(),200,await response.text());
   }
   await commit(start);
   await field.locator('.fieldwork-case').waitFor();
   assert.equal(await field.locator('[data-fieldwork-node="mystery:belladonna-lock"]').count(),0);
   await field.locator('[data-fieldwork-refresh]:not([disabled])').waitFor();
   await page.waitForTimeout(450);
   await field.locator('[data-fieldwork-refresh]:not([disabled])').waitFor();
   const lead=field.locator('[data-fieldwork-lead]');
   await lead.waitFor();
   await lead.press('Enter');
   assert.equal(await page.evaluate(()=>document.activeElement?.dataset.fieldworkNode),'mystery:belladonna-trace');
   assert.equal(posts.length,1);
   const capture=process.env.OMERTA_JOURNAL_CAPTURE;
   if(capture){
     await page.locator('#toast.show').waitFor({state:'hidden'});
     await field.locator('.fieldwork-mast').evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
     await page.screenshot({path:capture+'-'+width+'.png',animations:'disabled'});
   }
   await commit(field.locator('[data-fieldwork-node="mystery:belladonna-trace"] [data-fieldwork-action]'));
   await field.locator('[data-fieldwork-node="mystery:belladonna-lock"]').waitFor();
   await page.reload({waitUntil:'networkidle'});await open('fieldwork');
   await field.locator('[data-fieldwork-refresh]:not([disabled])').waitFor();
   await journal.press('Enter');await field.getByRole('heading',{name:'Your journal'}).waitFor();
   await card.getByRole('button',{name:'Read this journal'}).press('Enter');
   await field.locator('[data-fieldwork-node="mystery:belladonna-lock"]').waitFor();
   assert.equal(posts.length,2);
   assert.deepEqual(errors,[]);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   await page.goto(origin+'/?ui=classic');
   await page.locator('#tab-control-fieldwork').evaluate(el=>el.click());
   await field.locator('[data-fieldwork-view="inventory"]').waitFor();
   assert.equal(await field.evaluate(x=>getComputedStyle(x).getPropertyValue('--journal-lamp').trim()),'');
   await context.close();
   console.log(width+'px: native journal, first lead kept sealed until prior action, keyboard navigation writes nothing, progress persists, classic intact');
 }
} finally {await browser?.close();await app.close();}
