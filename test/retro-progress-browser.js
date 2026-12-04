import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Use disposable progress data.');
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
   await api('POST','/v1/character',token,{name:'Progress Test '+width});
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
   const {id}=await actor();
   await app.pool.query('UPDATE characters SET respect=5760 WHERE id=$1',[id]);
   await page.goto(origin+'/?ui=retro');await open('life');
   const board=page.getByRole('region',{name:'Progress Console'});
   const skillPoints=board.getByText('Available skill points',{exact:true}).locator('..').locator('dd');
   const before=await api('GET','/v1/skills',token), mastery=await api('GET','/v1/mastery',token);
   assert.equal(await skillPoints.innerText(),String(before.points.available));
   assert(await board.getByText(mastery.legend.total.toLocaleString('en-US')+' XP',{exact:true}).isVisible());
   await board.getByRole('button',{name:'View skill tree'}).press('Enter');
   assert.equal(await page.evaluate(()=>document.activeElement?.id),'retro-life-skills');
   assert.deepEqual(posts,[]);
   const fail=page.waitForResponse(r=>new URL(r.url()).pathname==='/v1/skills/broker'&&r.request().method()==='POST');
   await page.getByRole('button',{name:'Learn Broker',exact:true}).press('Enter');
   const refused=await fail;
   assert.equal((await refused.json()).error,'prereq');
   assert.equal((await api('GET','/v1/skills',token)).points.available,before.points.available);
   await page.locator('#toast.show').waitFor({state:'hidden'});
   const learned=await act(page.getByRole('button',{name:'Learn Fast Talker',exact:true}),'/v1/skills/fast_talker');
   const skill=before.tree.find(x=>x.id==='fast_talker');
   assert.equal((await api('GET','/v1/skills',token)).points.available,before.points.available-skill.cost);
   await page.locator('[data-respec1="fast_talker"]').waitFor();
   assert.equal(await skillPoints.innerText(),String(before.points.available-skill.cost));
   await page.reload();await open('life');
   await page.locator('[data-respec1="fast_talker"]').waitFor();
   assert.equal(await skillPoints.innerText(),String(before.points.available-skill.cost));
   await board.getByRole('button',{name:'View bloodline'}).press('Enter');
   assert.equal(await page.evaluate(()=>document.activeElement?.id),'retro-life-bloodline');
   assert.deepEqual(posts,['/v1/skills/broker','/v1/skills/fast_talker']);
   assert.deepEqual(errors,[]);assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   if(process.env.OMERTA_PROGRESS_CAPTURE){
     await board.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
     await page.screenshot({path:process.env.OMERTA_PROGRESS_CAPTURE+'-'+width+'.png',animations:'disabled'});
   }
   await page.goto(origin+'/?ui=classic');
   await page.locator('#tab-control-life').evaluate(el=>el.click());
   await page.locator('#tab-life.on [data-respec1="fast_talker"]').waitFor();
   assert.equal(await board.count(),0);
   await context.close();
   console.log(width+'px: canonical progression, native prerequisite refusal then exact skill-point spend, persistence and classic intact');
 }
} finally {await browser?.close();await app.close();}
