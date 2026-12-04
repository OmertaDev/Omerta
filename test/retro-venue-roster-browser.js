import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Use disposable venue data.');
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
   await api('POST','/v1/character',token,{name:'Venue Test '+width});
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
   const dismiss=async()=>{
     const modal=page.locator('.modal-bg[data-managed-dialog]:visible').first();
     if(await modal.count()){await page.keyboard.press('Escape');await modal.waitFor({state:'hidden'});}
   };
   const open=async id=>{
     const dir=page.locator('#retro-city-directory');
     await dir.locator('summary').waitFor();
     await dismiss();
     await dir.locator('summary').click();
     await dir.locator('[data-retro-tab="'+id+'"]').click();
   };
   const act=async(btn,path)=>{
     const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname===path);
     await btn.click();const reply=await response,body=await reply.json();
     assert.equal(reply.status(),200,JSON.stringify(body));return body;
   };
   await page.goto(origin+'/?ui=retro');
   const fight=page.getByRole('region',{name:'Fight Office'}), stable=page.getByRole('region',{name:'Stable Office'});
   await open('boxing');
   const boxing=await api('GET','/v1/boxing',token);
   await fight.getByText('Requires level '+boxing.minLevel,{exact:true}).waitFor();
   assert(await page.locator('#bx-sign').isDisabled());
   assert.deepEqual(posts,[]);
   await page.waitForLoadState('networkidle');
   await app.pool.query('UPDATE characters SET respect=1000000,cash=1000000,energy=100 WHERE id=$1',[(await actor()).id]);
   await page.reload({waitUntil:'networkidle'});
   await dismiss();
   if(!await page.locator('#tab-boxing.on').count()) await open('boxing');
   const capture=async(region,name)=>{
     if(!process.env.OMERTA_VENUE_CAPTURE)return;
     await page.locator('#toast.show').waitFor({state:'hidden'});
     await region.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
     await page.screenshot({path:process.env.OMERTA_VENUE_CAPTURE+'-'+name+'-'+width+'.png',animations:'disabled'});
   };
   await fight.getByRole('button',{name:'Sign a contender',exact:true}).press('Enter');
   assert.equal(await page.evaluate(()=>document.activeElement?.id),'retro-boxing-intake');
   await page.getByRole('textbox',{name:'Fighter name'}).fill('Mickey Ledger');
   const cash=(await actor()).cash;
   const boxer=await act(page.locator('#bx-sign'),'/v1/boxing/recruit');
   assert.equal((await actor()).cash,cash-boxing.recruitCost);
   await fight.getByText('1 / '+boxing.stableMax,{exact:true}).waitFor();
   const boxerTrain=await act(page.locator('#tab-boxing [data-train="power"]'),'/v1/boxing/train');
   assert(boxerTrain.value>boxer.power || (await api('GET','/v1/boxing',token)).stable[0].power>boxer.power);
   await page.reload({waitUntil:'networkidle'});
   await dismiss();
   if(!await page.locator('#tab-boxing.on').count()) await open('boxing');
   await page.locator('#tab-boxing').getByText('Mickey Ledger',{exact:false}).first().waitFor();
   await capture(fight,'fight');
   await open('stable');
   const rb=await api('GET','/v1/stable',token);
   await stable.getByText('Level '+rb.minLevel+' met',{exact:true}).waitFor();
   await stable.getByRole('button',{name:'Buy a racer',exact:true}).press('Enter');
   assert.equal(await page.evaluate(()=>document.activeElement?.id),'retro-stable-intake');
   await page.getByRole('combobox',{name:'Racer type and price'}).selectOption('dog');
   await page.getByRole('textbox',{name:'Racer name'}).fill('Night Ledger');
   const purse=(await actor()).cash;
   const dog=await act(page.locator('#st-buy'),'/v1/stable/buy');
   assert.equal((await actor()).cash,purse-rb.kinds.dog.cost);
   await stable.getByText('1 / '+rb.stableMax,{exact:true}).waitFor();
   const train='/v1/stable/train/'+dog.id;
   await act(page.locator('#tab-stable [data-train="speed"]'),train);
   assert((await api('GET','/v1/stable',token)).stable[0].speed>dog.speed);
   await page.reload({waitUntil:'networkidle'});
   await dismiss();
   if(!await page.locator('#tab-stable.on').count()) await open('stable');
   await page.locator('#tab-stable').getByText('Night Ledger',{exact:false}).first().waitFor();
   await capture(stable,'stable');
   assert.deepEqual(posts,['/v1/boxing/recruit','/v1/boxing/train','/v1/stable/buy',train]);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   assert.deepEqual(errors,[]);
   await page.goto(origin+'/?ui=classic');
   for(const [id,selector,region] of [['boxing','#bx-lb',fight],['stable','#st-lb',stable]]){
     await page.locator('#tab-control-'+id).evaluate(el=>el.click());
     await page.locator('#tab-'+id+'.on '+selector).waitFor();
     assert.equal(await region.count(),0);
   }
   await context.close();
   console.log(width+'px: level guard, exact boxer and greyhound cash debits, one training each, persisted roster, classic intact');
 }
} finally {await browser?.close();await app.close();}
