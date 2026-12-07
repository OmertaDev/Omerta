import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

async function addPlayer(pool, accountId) {
  await pool.query("INSERT INTO accounts (id, auth_provider, auth_subject) VALUES ($1, 'test', $1)", [accountId]);
  await pool.query('INSERT INTO account_persistent (account_id) VALUES ($1)', [accountId]);
  await pool.query('INSERT INTO characters (id, account_id, name, season) VALUES ($1, $2, $3, 1)', [`${accountId}-ch`, accountId, accountId.slice(0, 20)]);
}

assert(!process.env.DATABASE_URL,'Use disposable command center data.');
Object.assign(process.env,{INVITE_MODE:'off',RATE_LIMIT:'off',CORE_PROGRESSION:'on',
  WORLD_GRAPH_KERNEL:'on',COORDINATION_ENGINE:'on',COORDINATION_KNOWLEDGE:'on',
  COORDINATION_KNOWLEDGE_SHARING:'on',COORDINATION_OPERATIONS:'on',
  COORDINATION_ACCOUNT_IDS:'retro-center-390,retro-center-1440'});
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
   const account='retro-center-'+width;
   await addPlayer(app.pool,account);
   const token=app.jwt.sign({sub:account,tv:0});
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
   let failing=false;
   await context.route(u=>u.origin===origin&&u.pathname==='/v1/commands',route=>
     failing&&route.request().method()==='GET'
       ? route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'unavailable'})})
       : route.continue());
   await page.goto(origin+'/?ui=retro');await open('world');
   const world=page.locator('#tab-world .world-board');
   const refresh=world.getByRole('button',{name:'Refresh world',exact:true});
   await world.getByRole('heading',{name:'What can I do?',exact:true}).waitFor();
   await world.getByRole('heading',{name:'What am I waiting for?',exact:true}).waitFor();
   assert.equal(await world.evaluate(x=>getComputedStyle(x).getPropertyValue('--world-lamp').trim()),'#e1f4ac');
   const before=await actor(), board=await api('GET','/v1/commands',token);
   assert.equal(board.player.character.id,before.id);
   assert((await world.locator('.world-summary').innerText()).includes(board.player.character.name));
   const canvas=page.locator('#tab-world canvas');
   assert.equal(await canvas.count(),0);
   assert.equal(await page.locator('#retro-city-directory [data-retro-tab="city-walk"]').count(),0);
   failing=true;
   const failed=page.waitForResponse(r=>new URL(r.url()).pathname==='/v1/commands'&&r.status()===503);
   await refresh.press('Enter');await failed;
   await world.getByText('The city could not refresh this board. Try again.',{exact:true}).waitFor();
   assert.equal(await world.locator('[data-world-move]').count(),0);
   failing=false;
   const recovered=page.waitForResponse(r=>new URL(r.url()).pathname==='/v1/commands'&&r.status()===200);
   await refresh.press('Enter');await recovered;
   await world.getByRole('heading',{name:'What can I do?',exact:true}).waitFor();
   const after=await actor();assert.equal(after.cash,before.cash);assert.equal(after.omr,before.omr);
   assert.deepEqual(posts.filter(path=>path!=='/v1/commands/observations'),[]);
   assert.deepEqual(errors,[]);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   if(process.env.OMERTA_COMMAND_CAPTURE){
     await world.locator('.world-heading').evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
     await page.screenshot({path:process.env.OMERTA_COMMAND_CAPTURE+'-'+width+'.png',animations:'disabled'});
   }
   await page.goto(origin+'/?ui=classic');
   await page.locator('#tab-control-world').evaluate(el=>el.click());
   await world.locator('#world-refresh').waitFor();
   assert.equal(await world.evaluate(x=>getComputedStyle(x).getPropertyValue('--world-lamp').trim()),'');
   await context.close();
   console.log(width+'px: original command projection, failure clears moves, keyboard refresh recovers, no gameplay writes or avatar, classic intact');
 }
} finally {await browser?.close();await app.close();}
