import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Use disposable crew data.');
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
 const create=async name=>{
   const {token}=await api('POST','/v1/auth/guest');
   await api('POST','/v1/character',token,{name});
   const {character}=await api('GET','/v1/me',token);
   await app.pool.query("UPDATE characters SET respect=5000,loc='docks' WHERE id=$1",[character.id]);
   return token;
 };
 browser=await chromium.launch({executablePath,headless:true});
 for(const width of [390,1440]){
   const boss=await create('Crew Boss '+width),memberName='Crew Member '+width,member=await create(memberName);
   const {id}=await api('POST','/v1/crew',boss,{name:'Dock Crew '+width});
   await api('POST','/v1/crew/invite',boss,{name:memberName});
   const context=await browser.newContext({viewport:{width,height:width===390?844:1000},reducedMotion:'reduce',serviceWorkers:'block'});
   await context.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort());
   await context.addInitScript(token=>{
     localStorage.setItem('omerta_token',token);localStorage.setItem('omerta_tour2','1');localStorage.setItem('omerta_welcomed','1');
   },member);
   const page=await context.newPage(),errors=[],posts=[];
   page.setDefaultTimeout(12000);
   page.on('pageerror',e=>errors.push(e.message));
   page.on('request',r=>{if(r.method()==='POST')posts.push(new URL(r.url()).pathname);});
   const open=async()=>{
     const dir=page.locator('#retro-city-directory');
     await dir.locator('summary').waitFor();
     const modal=page.locator('.modal-bg[data-managed-dialog]:visible').first();
     if(await modal.count()){await page.keyboard.press('Escape');await modal.waitFor({state:'hidden'});}
     await dir.locator('summary').click();
     await dir.locator('[data-retro-tab="crew"]').click();
   };
   await page.goto(origin+'/?ui=retro');
   await open();
   const panel=page.getByRole('region',{name:'Crew Dispatch'});
   await panel.waitFor({timeout:6000});
   await panel.getByText('No crew yet',{exact:true}).waitFor();
   await panel.locator('[data-retro-crew-invites]').getByText('1',{exact:true}).waitFor();
   await panel.getByRole('button',{name:'View invites',exact:true}).press('Enter');
   assert(await page.locator('#retro-crew-invites').evaluate(el=>el===document.activeElement));
   assert.deepEqual(posts,[]);
   const action=async(button,path)=>{
     const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname===path);
     await button.click();
     const reply=await response;assert.equal(reply.status(),200,await reply.text());
   };
   const path='/v1/crew/accept/'+id;
   await action(page.locator('[data-do="POST '+path+'"]'),path);
   await panel.getByText('Crew member',{exact:true}).waitFor();
   const board=await api('GET','/v1/crew',member);
   assert.equal(board.crew.members.length,2);
   await panel.locator('[data-retro-crew-roster]').getByText('2 / '+board.maxMembers,{exact:true}).waitFor();
   assert.equal(await page.locator('[data-do^="DELETE /v1/crew/member/"]').count(),0);
   await panel.getByRole('button',{name:'Open crew room',exact:true}).press('Enter');
   const input=page.locator('#crew-say');
   assert(await input.evaluate(el=>el===document.activeElement));
   await input.fill('Local dispatch check '+width);
   await action(page.locator('#crew-send'),'/v1/crew/chat');
   await page.locator('#crew-room').getByText('Local dispatch check '+width,{exact:false}).waitFor();
   assert((await api('GET','/v1/crew/chat',boss)).messages.some(row=>row.text==='Local dispatch check '+width));
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   const to=process.env.OMERTA_CREW_CAPTURE;
   if(to){await panel.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));await page.screenshot({path:to+'-'+width+'.png',animations:'disabled'});}
   await page.reload();await open();await panel.getByText('Crew member',{exact:true}).waitFor();
   await page.locator('#crew-room').getByText('Local dispatch check '+width,{exact:false}).waitFor();
   assert.deepEqual(posts,[path,'/v1/crew/chat']);assert.deepEqual(errors,[]);
   await page.goto(origin+'/?ui=classic');
   await page.locator('#screen-main').waitFor();
   await page.locator('#tab-control-crew').evaluate(el=>el.click());
   await page.locator('#tab-crew.on #crew-say').waitFor();
   assert.equal(await panel.count(),0);
   await context.close();
   console.log('Crew Dispatch '+width+'px: real invitation, membership authority, single private chat post, persistence, classic intact.');
 }
} finally{await browser?.close();await app.close();}
