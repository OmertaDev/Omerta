import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';
import { recordPlayerIntel } from '../src/playerintel.ts';

assert(!process.env.DATABASE_URL,'Use disposable switchboard data.');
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
   await api('POST','/v1/character',token,{name:'Switchboard Test '+width});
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
   await page.goto(origin+'/?ui=retro');
   await open('discover');
   const board=page.getByRole('region',{name:'Player Switchboard'}), wire=page.getByRole('region',{name:'Wire Room'});
   await board.getByText('Off',{exact:true}).waitFor();
   await board.getByRole('button',{name:'District filter'}).press('Enter');
   assert.equal(await page.evaluate(()=>document.activeElement?.id),'retro-discover-filter');
   const select=page.getByRole('combobox',{name:'Filter players by district'});
   const district=await select.locator('option').nth(1).getAttribute('value');
   const filterRead=page.waitForResponse(r=>new URL(r.url()).searchParams.get('district')===district&&new URL(r.url()).pathname==='/v1/discovery');
   await select.focus();
   await select.selectOption(district);
   assert.equal((await filterRead).status(),200);
   await page.locator('#disc-clear').waitFor();
   assert.equal(await page.evaluate(()=>document.activeElement?.id),'disc-district');
   assert.deepEqual(posts,[]);
   const toggle=async(on)=>{
     const response=page.waitForResponse(r=>new URL(r.url()).pathname==='/v1/discovery/lfg'&&r.request().method()==='POST');
     await page.locator('#lfg-toggle').click();
     assert.equal((await response).status(),200);
     assert.equal((await api('GET','/v1/discovery',token)).me.lfg,on);
     await board.getByText(on?'Looking for a crew':'Off',{exact:true}).waitFor();
   };
   const to=process.env.OMERTA_SWITCH_CAPTURE;
   const capture=async(region,name)=>{if(to){await page.locator('#toast.show').waitFor({state:'hidden'});await region.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));await page.screenshot({path:to+'-'+name+'-'+width+'.png',animations:'disabled'});}};
   await toggle(true);
   await page.reload({waitUntil:'networkidle'});
   if(!await page.locator('#tab-discover.on').count()) await open('discover');
   await board.getByText('Looking for a crew',{exact:true}).waitFor();
   await capture(board,'discover');
   await toggle(false);
   await open('wire');
   const state=await api('GET','/v1/wire',token);
   assert.equal(state.bugsOnYou,0);
   await wire.getByText('Lines clear',{exact:true}).waitFor();
   assert.equal(await wire.getByText((state.taps||[]).length+' / '+state.tapMax,{exact:true}).count(),1);
   await capture(wire,'wire');
   await wire.getByRole('button',{name:'Sweep and trace'}).press('Enter');
   assert.equal(await page.evaluate(()=>document.activeElement?.id),'retro-wire-defense');
   const balance=(await actor()).omr;
   const traced=page.waitForResponse(r=>new URL(r.url()).pathname==='/v1/wire/trace'&&r.request().method()==='POST');
   const wireRefreshed=page.waitForResponse(r=>new URL(r.url()).pathname==='/v1/streets'&&r.request().method()==='GET');
   await page.locator('#wire-trace').click();
   const reply=await traced;
   assert.equal(reply.status(),200);
   assert.deepEqual((await reply.json()).watchers,[]);
   await wireRefreshed;
   await page.getByText('There are no active taps on your lines.',{exact:true}).waitFor();
   assert.equal((await actor()).omr,balance);
   assert.deepEqual(posts,['/v1/discovery/lfg','/v1/discovery/lfg','/v1/wire/trace']);
   const meNow=await actor();
   const {token:rivalTok}=await api('POST','/v1/auth/guest');
   await api('POST','/v1/character',rivalTok,{name:'Wire Mark '+width});
   const rivalChar=(await api('GET','/v1/me',rivalTok)).character;
   const meRow=(await app.pool.query('SELECT * FROM characters WHERE id=$1',[meNow.id])).rows[0];
   const rivalRow=(await app.pool.query('SELECT * FROM characters WHERE id=$1',[rivalChar.id])).rows[0];
   await recordPlayerIntel(app.pool,meRow.account_id,rivalRow,{source:'gossip',location:false});
   await app.pool.query('UPDATE account_persistent SET omr=100 WHERE account_id=$1',[meRow.account_id]);
   assert.equal((await actor()).omr,100);
   await page.keyboard.press('Escape');
   await open('wire');
   await page.locator('#wire-target option[value="'+rivalChar.id+'"]').waitFor({state:'attached'});
   await page.locator('#wire-target').selectOption(rivalChar.id);
   const tapReq=page.waitForResponse(r=>new URL(r.url()).pathname==='/v1/wire/tap/'+rivalChar.id&&r.request().method()==='POST');
   await page.locator('#wire-tap-go').click();
   const tapReply=await tapReq;
   assert.equal(tapReply.status(),200,await tapReply.text());
   await wire.getByText('1 / '+state.tapMax,{exact:true}).waitFor();
   await page.locator('#tab-wire .card',{hasText:'Wire Mark '+width}).first().waitFor();
   await capture(wire,'wire');
   await page.reload({waitUntil:'networkidle'});
   if(!await page.locator('#tab-wire.on').count()) await open('wire');
   await wire.getByText('1 / '+state.tapMax,{exact:true}).waitFor();
   await page.locator('#tab-wire .card',{hasText:'Wire Mark '+width}).first().waitFor();
   await page.keyboard.press('Escape');
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   assert.deepEqual(errors,[]);
   await page.goto(origin+'/?ui=classic');
   for(const [id,selector,region] of [['discover','#lfg-toggle',board],['wire','#wire-trace',wire]]){
     await page.locator('#tab-control-'+id).evaluate(el=>el.click());
     await page.locator('#tab-'+id+'.on '+selector).waitFor();
     assert.equal(await region.count(),0);
   }
   await context.close();
   console.log(width+'px: discovery reads/filter, crew signal on/off persisted, wire trace free and clear, classic intact');
 }
} finally {await browser?.close();await app.close();}
