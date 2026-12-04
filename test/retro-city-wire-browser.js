import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Use disposable City data.');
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
   await api('POST','/v1/character',token,{name:'City Wire Test '+width});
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
   await page.goto(origin+'/?ui=retro',{waitUntil:'networkidle'});await open('city');
   const wire=page.getByRole('region',{name:'City Wire'});
   const c=await api('GET','/v1/city'), cw=await api('GET','/v1/citywide',token);
   const read=async key=>wire.getByText(key,{exact:true}).locator('..').locator('dd').innerText();
   assert.equal(await read('Forecast'),c.forecast.length+' bulletins');
   const shipment=cw.shipment;
   assert.equal(await read('Shipment shared stock'),shipment?.material?shipment.cityLeft+' crates left':shipment?'No shipment listed':'Unavailable');
   assert.equal(await read('Crew raids'),Array.isArray(cw.raids?.raids)?cw.raids.raids.length+' on board':'Unavailable');
   for(const [name,key] of [['View district prices','prices'],['View forecast','forecast'],['View crew raids','raids']]){
     await wire.getByRole('button',{name,exact:true}).press('Enter');
     assert.equal(await page.evaluate(()=>document.activeElement?.id),'retro-city-'+key);
   }
   assert.equal(await page.locator('#tab-city canvas').count(),0);
   assert.deepEqual(posts,[]);assert.deepEqual(errors,[]);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   if(process.env.OMERTA_CITY_WIRE_CAPTURE){
     await wire.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
     await page.screenshot({path:process.env.OMERTA_CITY_WIRE_CAPTURE+'-'+width+'.png',animations:'disabled'});
   }
   await page.goto(origin+'/?ui=classic');
   await page.locator('#tab-control-city').evaluate(el=>el.click());
   await page.locator('#tab-city.on [data-retro-dossier-target="city-forecast"]').waitFor();
   assert.equal(await wire.count(),0);
   await context.close();
   console.log(width+'px: exact city and citywide reads, three keyboard sections, no writes, canvas or classic changes');
 }
} finally {await browser?.close();await app.close();}
