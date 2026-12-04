import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Use disposable Content Desk data.');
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
   await api('POST','/v1/character',token,{name:'File Room Test '+width});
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
   let deskReads=0, unavailable=true;
   await context.route('**/v1/content',r=>{
     deskReads++;
     if(unavailable)return r.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'unavailable',message:'Temporary fixture interruption.'})});
     return r.continue();
   });
   await page.goto(origin+'/?ui=retro');await open('desk');
   const desk=page.locator('#tab-desk .content-desk'), retry=desk.getByRole('button',{name:'Try again',exact:true});
   await desk.getByRole('alert').getByText('Could not load your records.').waitFor({timeout:6000}).catch(async err=>{console.error(JSON.stringify({deskReads,inside:await page.locator('#tab-desk').innerText(),errors}));throw err;});
   assert(deskReads>=1);
   unavailable=false;
   await retry.press('Enter');
   const nav=desk.getByRole('navigation',{name:'Content Desk sections'});
   await nav.getByRole('button',{name:'Cases'}).waitFor();
   const {instances=[],crafting=[],storyFlags=[]}=await api('GET','/v1/content',token);
   const number=await desk.locator('.desk-summary b').allTextContents();
   assert.deepEqual(number.map(n=>Number(n.replaceAll(',',''))),[
     instances.filter(r=>['forming','active'].includes(r.status)).length,
     crafting.reduce((s,w)=>s+(w.sources||[]).filter(x=>x.eligible).length,0),
     crafting.reduce((s,w)=>s+(w.exchange?.listings||[]).length,0),
     storyFlags.length+instances.filter(x=>x.status==='completed').length
   ]);
   for(const [label,id] of [['Workshop','workshop'],['Exchange','exchange'],['Archive','archive'],['Cases','cases']]){
     const tab=nav.getByRole('button',{name:label,exact:true});
     await tab.press('Enter');
     assert.equal(await tab.getAttribute('aria-pressed'),'true');
     assert.equal(await page.evaluate(()=>document.activeElement?.dataset.deskView),id);
   }
   assert(deskReads>=2);
   assert.deepEqual(posts,[]);assert.deepEqual(errors,[]);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   if(process.env.OMERTA_FILE_CAPTURE){
     await desk.locator('.desk-mast').evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
     await page.screenshot({path:process.env.OMERTA_FILE_CAPTURE+'-'+width+'.png',animations:'disabled'});
   }
   await page.goto(origin+'/?ui=classic');
   await page.locator('#tab-control-desk').evaluate(el=>el.click());
   await desk.locator('.desk-nav').waitFor();
   assert.notEqual(await desk.evaluate(x=>getComputedStyle(x).getPropertyValue('--om-action-primary').trim()),'#d5eda1');
   await context.close();
   console.log(width+'px: first-read failure and explicit retry, exact native counts, four keyboard sections, no mutations, classic intact');
 }
} finally {await browser?.close();await app.close();}
