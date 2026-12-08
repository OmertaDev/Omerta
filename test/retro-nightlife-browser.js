import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Use disposable nightlife data.');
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
   await api('POST','/v1/character',token,{name:'Nightlife Test '+width});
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
     await btn.click();const reply=await response,body=await reply.json();
     assert.equal(reply.status(),200,JSON.stringify(body));return body;
   };
   const district=width===390?'neon':'docks', {id}=await actor();
   await app.pool.query('UPDATE characters SET loc=$2,cash=2000000 WHERE id=$1',[id,district]);
   await page.goto(origin+'/?ui=retro');
   await open('speakeasy');
   const office=page.getByRole('region',{name:'Nightlife Office'}), button=page.locator('#sp-open');
   const initial=await api('GET','/v1/speakeasy',token);
   await office.getByText('Requires level '+initial.minLevel,{exact:true}).waitFor();
   assert(await button.isDisabled());
   await page.waitForLoadState('networkidle');
   await app.pool.query('UPDATE characters SET respect=1000000 WHERE id=$1',[id]);
   await page.reload();await open('speakeasy');
   await office.getByText('Made status required',{exact:true}).waitFor();
   assert(await button.isDisabled());
   await page.waitForLoadState('networkidle');
   await office.getByRole('button',{name:'View opening terms',exact:true}).press('Enter');
   await page.waitForFunction(()=>document.activeElement?.id==='retro-club-work',{timeout:5000});
   assert.deepEqual(posts,[]);
   await app.pool.query("UPDATE account_persistent SET made_until=now()+interval '30 days' WHERE account_id=(SELECT account_id FROM characters WHERE id=$1)",[id]);
   await page.reload();await open('speakeasy');
   await office.getByText(/game cash/).waitFor();
   const cash=(await actor()).cash;
   const opening='/v1/speakeasy/'+district+'/open', openingResult=await act(button,opening);
   assert.equal(openingResult.opened,true);
   assert.equal((await actor()).cash,cash-initial.openCost);
   await office.getByText('Uncollected bar take',{exact:true}).waitFor();
   await app.pool.query("UPDATE speakeasies SET income_at=now()-interval '2 hours' WHERE district_id=$1",[district]);
   await page.reload();await open('speakeasy');
   const before=await actor();
   assert(before.speakeasy.pending>0);
   const pending=office.getByText('Uncollected bar take',{exact:true}).locator('..').locator('dd');
   const presented=Number((await pending.innerText()).replace(/[^0-9]/g,''));
   assert(presented>0 && Math.abs(presented-before.speakeasy.pending)<120);
   const capture=process.env.OMERTA_CLUB_CAPTURE;
   if(capture){
     await office.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
     await page.screenshot({path:capture+'-'+width+'.png',animations:'disabled'});
   }
   const take='/v1/speakeasy/collect';
   const result=await act(page.locator('[data-do="POST '+take+'"]'),take);
   assert(result.collected>0);
   assert.equal(result.gross-result.upkeep,result.collected);
   assert.equal((await actor()).cash,before.cash+result.collected);
   await page.waitForFunction(()=>{const d=[...document.querySelectorAll('.retro-nightlife-office dt')].find(x=>x.textContent==='Uncollected bar take');const n=d?.nextElementSibling?.textContent;return !!n && /game cash/.test(n) && Number(n.replace(/[^0-9]/g,''))<120;});
   assert.deepEqual(posts,[opening,take]);assert.deepEqual(errors,[]);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   await page.goto(origin+'/?ui=classic');
   await page.locator('#tab-control-speakeasy').evaluate(el=>el.click());
   await page.locator('#tab-speakeasy.on #sp-nl').waitFor();
   assert.equal(await office.count(),0);
   await context.close();
   console.log(width+'px: level and Made status guards, exact club cost, local ownership, gross/upkeep/net collection, unchanged classic');
 }
} finally {await browser?.close();await app.close();}
