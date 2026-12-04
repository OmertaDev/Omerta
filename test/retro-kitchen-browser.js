import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Use disposable Kitchen data.');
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
   await api('POST','/v1/character',token,{name:'Kitchen Test '+width});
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
   const {id}=await actor();
   await app.pool.query('UPDATE characters SET cash=1000000,heat=30 WHERE id=$1',[id]);
   await page.goto(origin+'/?ui=retro');await open('kitchen');
   const consoleBoard=page.getByRole('region',{name:'Kitchen Control'});
   await consoleBoard.getByText('No lab',{exact:true}).waitFor();
   await consoleBoard.getByText('None running',{exact:true}).waitFor();
   await consoleBoard.getByRole('button',{name:'View lab'}).press('Enter');
   assert.equal(await page.evaluate(()=>document.activeElement?.id),'retro-kitchen-lab');
   assert.deepEqual(posts,[]);
   const before=await actor(), first='/v1/kitchen/lab/upgrade';
   const rules=(await api('GET','/v1/rules')).kitchens;
   const upgraded=await act(page.locator('[data-do="POST '+first+'"]'),first);
   assert.equal(upgraded.lab,rules[0].id);
   assert.equal((await actor()).cash,before.cash-rules[0].cost);
   await consoleBoard.getByText(upgraded.name,{exact:true}).waitFor({timeout:4000}).catch(async err=>{console.error(JSON.stringify({layout:await page.locator('#tab-kitchen').innerText(),visible:await consoleBoard.count(),errors,lab:(await actor()).lab,posts}));throw err;});
   await consoleBoard.getByRole('button',{name:'View wages'}).press('Enter');
   const wages=page.locator('#retro-kitchen-wages');
   assert.equal(await page.evaluate(()=>document.activeElement?.id),'retro-kitchen-wages');
   const details=wages.locator('..');if(!await details.evaluate(x=>x.open))await wages.press('Enter');
   const hire='/v1/kitchen/crew/hire', provision=await actor();
   const hired=await act(page.locator('[data-do="POST '+hire+'"]'),hire);
   assert.equal(hired.crew,1);assert.equal(hired.cost,provision.crewNextCost);
   assert.equal((await actor()).cash,provision.cash-hired.cost-hired.settled);
   await page.reload();await open('kitchen');
   await consoleBoard.getByText(upgraded.name,{exact:true}).waitFor({timeout:4000}).catch(async err=>{console.error(JSON.stringify({layout:await page.locator('#tab-kitchen').innerText(),visible:await consoleBoard.count(),errors,lab:(await actor()).lab,posts}));throw err;});
   assert.equal((await actor()).crew,1);
   const hw=page.locator('#retro-kitchen-wages');
   if(!await hw.locator('..').evaluate(x=>x.open))await hw.press('Enter');
   await page.locator('[data-do="POST /v1/kitchen/crew/wages"]').waitFor();
   assert.deepEqual(posts,[first,hire]);assert.deepEqual(errors,[]);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   if(process.env.OMERTA_KITCHEN_CAPTURE){
     await consoleBoard.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
     await page.screenshot({path:process.env.OMERTA_KITCHEN_CAPTURE+'-'+width+'.png',animations:'disabled'});
   }
   await page.goto(origin+'/?ui=classic');
   await page.locator('#tab-control-kitchen').evaluate(el=>el.click());
   await page.locator('#tab-kitchen.on #cook-go').waitFor();
   assert.equal(await consoleBoard.count(),0);
   await context.close();
   console.log(width+'px: no-lab and idle-batch view, exact upgrade and hire debits, persisted state, classic intact');
 }
} finally {await browser?.close();await app.close();}
