import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Disposable fixture only');
process.env.INVITE_MODE='off'; process.env.RATE_LIMIT='off';
const app=await buildServer();
let browser;
try {
  await app.listen({host:'127.0.0.1',port:0});
  const origin='http://127.0.0.1:'+app.server.address().port;
  const executablePath=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','/usr/bin/chromium'].find(p=>p&&fs.existsSync(p));
  assert(executablePath,'Chromium required');
  browser=await chromium.launch({executablePath,headless:true});
  for(const [width,retro] of [[390,true],[1440,true],[390,false]]){
    const context=await browser.newContext({viewport:{width,height:width===390?844:960},reducedMotion:'reduce',serviceWorkers:'block'});
    await context.route('**/*',route=>route.request().url().startsWith(origin+'/')?route.continue():route.abort());
    const page=await context.newPage(),writes=[],errors=[],motion=[];
    page.setDefaultTimeout(10000);
    page.on('request',r=>{
      if(!['GET','HEAD'].includes(r.method())) writes.push(new URL(r.url()).pathname);
      if(r.url().includes('hero-ambient-v2.mp4')) motion.push(r.url());
    });
    page.on('pageerror',e=>errors.push(e.message));
    const start=origin+'/'+(retro?'':'?ui=classic');
    await page.goto(start);
    const launch=page.getByRole('link',{name:/Auction & Deed details/});
    assert.equal(await launch.getAttribute('href'),'/sale');
    const hero=page.locator('#screen-auth .hero');
    const cta=hero.locator('#btn-guest');
    await cta.waitFor();
    if(retro) await page.locator('html[data-omerta-skin=retro]').waitFor({state:'attached',timeout:4500}).catch(async error=>{console.log(page.url(),await page.evaluate(()=>typeof window.createOmertaRetroConsole),errors);throw error;});
    assert.equal(await page.locator('html').getAttribute('data-omerta-skin'),retro?'retro':null);
    const skin=await cta.evaluate(el=>getComputedStyle(el).backgroundImage);
    if(retro) assert.match(skin,/rgb\(227, 249, 188\)/);
    else assert.doesNotMatch(skin,/rgb\(227, 249, 188\)/);
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    const guestBox=await cta.boundingBox();
    assert(guestBox&&guestBox.y+guestBox.height<=844);
    if(retro&&process.env.OMERTA_BOOT_CAPTURE) await page.screenshot({path:process.env.OMERTA_BOOT_CAPTURE+'-'+width+'.png',animations:'disabled'});
    await hero.getByRole('link',{name:'The gameplay',exact:true}).press('Enter');
    await page.waitForURL(start+'#city-guide');
    await page.locator('#city-guide-title').waitFor();
    await page.locator('#screen-auth .landing-routes').getByRole('link',{name:'Read the beginner guide',exact:false}).click();
    await page.waitForURL(origin+'/guides/getting-started');
    await page.getByRole('heading',{name:'First night in Omertà'}).waitFor();
    assert.deepEqual(writes,[],'Navigation does not open or create a guest session');
    await page.goto(start);
    await cta.click();
    await page.locator('#new-name').waitFor();
    await page.locator('#new-name').fill('Boot '+width+(retro?' Retro':' Classic'));
    await page.locator('#btn-create').click();
    await page.locator('#screen-main').waitFor();
    assert(writes.includes('/v1/auth/guest')&&writes.includes('/v1/character'));
    assert.deepEqual(motion,[],'Reduced motion must not trigger automatic hero video loads');
    assert.deepEqual(errors,[]);
    await context.close();
    console.log(width+'px retro='+retro+': landing links and real guest entry verified');
  }
}finally{ await browser?.close(); await app.close(); }
