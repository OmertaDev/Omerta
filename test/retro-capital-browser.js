import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Use disposable portfolio state.');
Object.assign(process.env,{INVITE_MODE:'off',RATE_LIMIT:'off',CHAIN_ENABLED:'off'});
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
   await api('POST','/v1/character',token,{name:'Capital Test '+width});
   const {character}=await api('GET','/v1/me',token);
   await app.pool.query('UPDATE account_persistent SET omr=275 WHERE account_id=(SELECT account_id FROM characters WHERE id=$1)',[character.id]);
   const context=await browser.newContext({viewport:{width,height:width===390?844:1000},reducedMotion:'reduce',serviceWorkers:'block'});
   await context.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort());
   await context.addInitScript(token=>{
     localStorage.setItem('omerta_token',token);localStorage.setItem('omerta_tour2','1');localStorage.setItem('omerta_welcomed','1');
     window.__portfolioWalletRequests=0;
     Object.defineProperty(window,'ethereum',{value:{request:async()=>{window.__portfolioWalletRequests++;throw Error('Unexpected wallet request in read-only Portfolio test');}}});
   },token);
   const page=await context.newPage(),errors=[],posts=[];
   page.setDefaultTimeout(15000);
   page.on('pageerror',e=>errors.push(e.message));
   page.on('request',r=>{if(r.method()==='POST')posts.push(new URL(r.url()).pathname);});
   await page.goto(origin+'/?ui=retro');
   const dir=page.locator('#retro-city-directory');
   await dir.locator('summary').waitFor();
   const modal=page.locator('.modal-bg[data-managed-dialog]:visible').first();
   if(await modal.count()){await page.keyboard.press('Escape');await modal.waitFor({state:'hidden'});}
   await dir.locator('summary').click();
   await dir.locator('[data-retro-tab="portfolio"]').click();
   const panel=page.getByRole('region',{name:'Game OMR and wallet status'});
   await panel.waitFor({timeout:7000});
   await panel.getByText('275 OMR',{exact:true}).waitFor();
   await panel.getByText('Not linked',{exact:true}).waitFor();
   await panel.getByText('Not minted',{exact:true}).waitFor();
   const rail=page.locator('#capital-eth-staking');
   await rail.getByRole('button',{name:'Refresh',exact:true}).waitFor();
   const server=await api('GET','/v1/eth-staking',token);
   assert.equal(server.available,false);
   assert((await rail.innerText()).includes(server.reason));
   assert.equal(await rail.locator('[data-eth-approve],[data-eth-stake],[data-eth-claim]').count(),0);
   const nav=page.getByRole('navigation',{name:'Capital Desk sections'});
   await nav.getByRole('link',{name:'Deed status'}).waitFor();
   await nav.getByRole('link',{name:'Character status'}).waitFor();
   assert.equal(await page.locator('#withdraw-go,#mint-go').count(),0);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   const to=process.env.OMERTA_PORTFOLIO_CAPTURE;
   if(to){await page.locator('#capital-overview').evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));await page.screenshot({path:to+'-'+width+'.png',animations:'disabled'});}
   await nav.getByRole('link',{name:'Deed status'}).press('Enter');
   await page.locator('#tab-deeds.on').waitFor();
   assert.deepEqual(posts,[]);assert.deepEqual(errors,[]);
   assert.equal(await page.evaluate(()=>window.__portfolioWalletRequests),0);
   await page.goto(origin+'/?ui=classic');
   await page.locator('#screen-main').waitFor();
   await page.locator('#tab-control-portfolio').evaluate(el=>el.click());
   await page.locator('#tab-portfolio.on #capital-overview').waitFor();
   assert.equal(await panel.count(),0);
   await context.close();
   console.log('Capital Desk '+width+'px: game/wallet separation, dormant ETH controls, native Deed navigation, zero sends, classic intact.');
 }
} finally{await browser?.close();await app.close();}
