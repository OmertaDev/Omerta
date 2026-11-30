import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Use disposable Store and Tools data.');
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
   await api('POST','/v1/character',token,{name:'Counter Test '+width});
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
   await page.goto(origin+'/?ui=retro');await open('store');
   const store=page.getByRole('region',{name:'Store Counter'}), shelf=page.locator('#tab-store');
   await store.getByText('Inactive',{exact:true}).waitFor();
   const actual=await api('GET','/v1/store',token);
   const holdings=await actor();
   assert.equal(await store.getByText('Recorded mint credits',{exact:true}).locator('..').locator('dd').innerText(),String(actual.owned.mintCredits));
   assert.equal(await store.getByText('Game OMR',{exact:true}).locator('..').locator('dd').innerText(),String(holdings.omr));
   const checkout=shelf.getByRole('button',{name:'ETH checkout inactive',exact:true});
   assert(await checkout.count()>0);
   for(const item of await checkout.all())assert(await item.isDisabled());
   await store.getByRole('button',{name:'View shelf'}).press('Enter');
   assert.equal(await page.evaluate(()=>document.activeElement?.id),'retro-store-shelf');
   const capture=async(locator,name)=>{
     if(!process.env.OMERTA_TOOLS_CAPTURE)return;
     await locator.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
     await page.screenshot({path:process.env.OMERTA_TOOLS_CAPTURE+'-'+name+'-'+width+'.png',animations:'disabled'});
   };
   await capture(store,'store');
   await open('deck');
   const deck=page.locator('#tab-deck');
   await deck.getByRole('heading',{name:'Tools Console',exact:true}).waitFor();
   const route=deck.getByRole('combobox',{name:'Game API route'});
   const category=deck.getByRole('combobox',{name:'Tool category'});
   assert.equal(await route.locator('option:checked').innerText(),'GET /v1/market/prices');
   assert.equal(await deck.getByRole('textbox',{name:'Command request body'}).count(),0);
   const response=page.waitForResponse(r=>r.request().method()==='GET'&&new URL(r.url()).pathname==='/v1/market/prices');
   await deck.getByRole('button',{name:'Run read',exact:true}).press('Enter');
   assert.equal((await response).status(),200);
   await category.selectOption({label:'Money & $OMR'});
   assert.equal(await route.inputValue(),'');
   assert(await deck.locator('.retro-tools-submit').isDisabled(), await deck.locator('.retro-tools-submit').evaluate(x=>x.outerHTML));
   await category.selectOption({label:'Garage & Workshop'});
   assert.equal(await route.locator('option:checked').innerText(),'GET /v1/market/prices');
   await page.locator('#toast.show').waitFor({state:'hidden'});
   await capture(deck.locator('.retro-tools-mast'),'deck');
   assert.deepEqual(posts,[]);assert.deepEqual(errors,[]);
   assert.equal((await actor()).omr,holdings.omr);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   await page.goto(origin+'/?ui=classic');
   await page.locator('#tab-control-deck').evaluate(el=>el.click());
   await deck.getByRole('button',{name:'SEND',exact:true}).waitFor();
   assert.equal(await deck.getByRole('heading',{name:'Tools Console',exact:true}).count(),0);
   await context.close();
   console.log(width+'px: Store inactive, real account entitlements, read-first and unset Tools group, zero writes; classic intact');
 }
} finally {await browser?.close();await app.close();}
