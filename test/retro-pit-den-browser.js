import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Use disposable pit and Den data.');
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
   await api('POST','/v1/character',token,{name:'Pit Console Test '+width});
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
     const racesRead=id==='races'?page.waitForResponse(r=>r.request().method()==='GET'&&new URL(r.url()).pathname==='/v1/races'):null;
     await dir.locator('summary').click();
     await dir.locator('[data-retro-tab="'+id+'"]').click();
     if(racesRead)await racesRead;
   };
   const act=async(btn,path)=>{
     const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname===path);
     await btn.click();const reply=await response,body=await reply.json();
     assert.equal(reply.status(),200,JSON.stringify(body));return body;
   };
   await page.goto(origin+'/?ui=retro');
   await open('races');
   const pit=page.getByRole('region',{name:'Pit Console'}), den=page.getByRole('region',{name:'The Den',exact:true});
   await pit.waitFor();
   assert(await page.locator('[data-npc="backalley"]').isDisabled());
   const car=randomUUID(), {id}=await actor();
   await page.waitForLoadState('networkidle');
   await app.pool.query('UPDATE characters SET respect=9000,speed=200,cash=2000000 WHERE id=$1',[id]);
   await app.pool.query("INSERT INTO cars (id,character_id,model_id,trim_id) VALUES ($1,$2,'pigeon','stock')",[car,id]);
   await page.reload({waitUntil:'networkidle'});await open('races');await page.waitForLoadState('networkidle');
   await page.locator('[data-tune="'+car+'"]').waitFor();
   await pit.getByText('No cooldown',{exact:true}).waitFor();
   await pit.getByRole('button',{name:'View garage'}).press('Enter');
   await page.waitForFunction(()=>document.activeElement?.id==='retro-race-garage',null,{timeout:3000});
   assert.equal(await page.evaluate(()=>document.activeElement?.id),'retro-race-garage');
   assert.deepEqual(posts,[]);
   const cash=(await actor()).cash, before=await api('GET','/v1/races',token);
   await act(page.locator('[data-tune="'+car+'"]'),'/v1/races/tune/'+car);
   assert.equal((await actor()).cash,cash-before.tune.cost);
   const tuned=await api('GET','/v1/races',token);
   assert.equal(tuned.cars[0].tune,1);
   assert(tuned.cars[0].power>before.cars[0].power);
   await page.locator('[data-tune="'+car+'"]').filter({hasText:'(1/'}).waitFor();
   await pit.getByRole('button',{name:'View circuit'}).press('Enter');
   const picker=page.getByRole('combobox',{name:'Choose a circuit car'});await picker.selectOption(car);
   const stake=(await actor()).cash;
   const race=await act(page.locator('[data-npc="backalley"]'),'/v1/races/npc');
   assert.equal((await actor()).cash,stake-race.fee+race.purse);
   await pit.getByText('Cooling down',{exact:true}).waitFor();
   assert(await page.locator('[data-npc="backalley"]').isDisabled());
   await page.reload({waitUntil:'networkidle'});await open('races');await page.waitForLoadState('networkidle');
   await page.locator('[data-tune="'+car+'"]').filter({hasText:'(1/'}).waitFor();
   const to=process.env.OMERTA_PIT_CAPTURE;
   const capture=async(region,name)=>{
     if(!to)return;
     await page.locator('#toast.show').waitFor({state:'hidden'});
     await region.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
     await page.screenshot({path:to+'-'+name+'-'+width+'.png',animations:'disabled'});
   };
   await capture(pit,'races');
   await open('den');
   const table=await api('GET','/v1/casino',token), settled=(await actor()).cash;
   const money=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:0});
   await den.getByText(money.format(table.dice.minBet)+' to '+money.format(table.dice.maxBet),{exact:false}).waitFor();
   await capture(den,'den');
   for(const [key,name] of [['den-craps','Street Craps'],['den-numbers','The Numbers'],['den-blackjack','Blackjack']]){
     await den.getByRole('button',{name,exact:true}).press('Enter');
     assert.equal(await page.evaluate(()=>document.activeElement?.id),'retro-'+key);
   }
   assert.equal(await page.getByRole('textbox',{name:'Street Craps stake'}).count(),1);
   assert((await page.locator('#tab-den').innerText()).includes(String(table.fair.today).slice(0,16)));
   assert.equal((await actor()).cash,settled);
   await den.getByRole('button',{name:'Blackjack',exact:true}).press('Enter');
   await page.waitForLoadState('networkidle');
   await app.pool.query("UPDATE characters SET loc='neon' WHERE id=$1",[id]);
   await page.reload();await open('den');
   await den.getByRole('button',{name:'Blackjack',exact:true}).press('Enter');
   const bjDeal=await act(page.locator('#bj-go'),'/v1/casino/blackjack');
   if(!bjDeal.done){
     await page.locator('#tab-den .pc').first().waitFor();
     await page.locator('#tab-den .pc.down').waitFor();
     await page.reload();await open('den');
     await page.locator('#tab-den .pc').first().waitFor();
     if(to){await page.locator('#retro-den-blackjack').evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));await page.screenshot({path:to+'-den-bj-'+width+'.png',animations:'disabled'});}
     await act(page.locator('[data-do="POST /v1/casino/blackjack/stand"]'),'/v1/casino/blackjack/stand');
   }
   assert.deepEqual(posts,['/v1/races/tune/'+car,'/v1/races/npc','/v1/casino/blackjack',...(bjDeal.done?[]:['/v1/casino/blackjack/stand'])]);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   assert.deepEqual(errors,[]);
   await page.goto(origin+'/?ui=classic');
   for(const [id,selector,region] of [['races','#rc-car',pit],['den','#num-go',den]]){
     await page.locator('#tab-control-'+id).evaluate(el=>el.click());
     await page.locator('#tab-'+id+'.on '+selector).waitFor();
     assert.equal(await region.count(),0);
   }
   await context.close();
   console.log(width+'px: circuit gate, exact tune and race cash, cooldown/reload, Den quote and no-submit keyboard routes, classic intact');
 }
} finally {await browser?.close();await app.close();}
