import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL, 'Use isolated profile data.');
process.env.INVITE_MODE='off';
process.env.RATE_LIMIT='off';
const executablePath=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium'].find(file=>file&&fs.existsSync(file));
assert(executablePath);
const app=await buildServer();
let browser;
try {
  await app.listen({host:'127.0.0.1',port:0});
  const origin='http://127.0.0.1:'+app.server.address().port;
  const api=async(method,url,token,payload)=>{
    const r=await app.inject({method,url,headers:token?{authorization:'Bearer '+token}:{},payload});
    assert.equal(r.statusCode,200,url);
    return r.json();
  };
  browser=await chromium.launch({executablePath,headless:true});
  for(const width of [390,1440]){
    const {token}=await api('POST','/v1/auth/guest');
    await api('POST','/v1/character',token,{name:'Record Test '+width});
    const context=await browser.newContext({viewport:{width,height:width===390?844:1000},reducedMotion:'reduce',serviceWorkers:'block'});
    await context.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort());
    await context.addInitScript(token=>{
      localStorage.setItem('omerta_token',token);localStorage.setItem('omerta_tour2','1');localStorage.setItem('omerta_welcomed','1');
    },token);
    const page=await context.newPage(),errors=[],posts=[];
    page.setDefaultTimeout(12000);
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',r=>{ if(r.method()==='POST') posts.push(new URL(r.url()).pathname); });
    await page.goto(origin+'/?ui=retro');
    const open=async id=>{
      const dir=page.locator('#retro-city-directory');
      await dir.locator('summary').click();
      await dir.locator('[data-retro-tab="'+id+'"]').click();
      await page.locator('#tab-'+id+'.on').waitFor({state:'attached'});
    };
    await open('profile');
    await page.locator('#tab-profile .msp-banner').waitFor();
    const panel=page.getByRole('region',{name:'Player Record'});
    await panel.waitFor({timeout:5000});
    const {character}=await api('GET','/v1/me',token);
    for(const [value,max] of [['health',null],['energy','maxEnergy'],['nerve','maxNerve']]){
      const card=panel.locator('[data-retro-player-stat="'+value+'"]');
      assert.equal((await card.getAttribute('value')),String(character[value]));
      assert.equal((await card.getAttribute('max')),String(max ? character[max] : 100));
    }
    assert.equal(await page.getByAltText('Sealed bloodline artwork').count(),1);
    assert.match(await panel.innerText(),/Wallet not linked/);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
    const to=process.env.OMERTA_PROFILE_CAPTURE;
    if(to) await page.screenshot({path:to+'-'+width+'.png',animations:'disabled'});
    const prior=posts.length;
    await panel.getByRole('button',{name:'Edit my story'}).press('Enter');
    const bio=page.locator('#prof-bio');
    assert(await bio.evaluate(e=>e===document.activeElement));
    assert.equal(posts.length,prior,'Jumping to the editor is read-only.');
    const bioValue='Recorded on a local test street '+width+'.';
    await bio.fill(bioValue);
    const saved=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/v1/identity/bio');
    await page.locator('#prof-bio-save').click();
    assert.equal((await saved).status(),200);
    assert.equal((await api('GET','/v1/profile',token)).bio,bioValue);
    await page.reload({waitUntil:'networkidle'});
    if(!await page.locator('#tab-profile.on').count()) await open('profile');
    await bio.waitFor();
    assert.equal(await bio.inputValue(),bioValue);
    await app.pool.query('UPDATE characters SET jail_until=$2 WHERE id=$1',[character.id,new Date(Date.now()+120000)]);
    await page.reload({waitUntil:'networkidle'});
    await page.locator('#tab-pen.on').waitFor({state:'attached'});
    const modal=page.locator('.modal-bg[data-managed-dialog]:visible').first();
    if(await modal.count()){ await page.keyboard.press('Escape'); await modal.waitFor({state:'hidden'}); }
    await open('profile');
    await panel.getByText(/In lockup/).waitFor();
    await panel.getByRole('button',{name:'View estate'}).press('Enter');
    await page.locator('#tab-estate.on').waitFor();
    assert(!posts.some(p=>/wallet|mint|(^|\/)estate(\/|$)/.test(p)));
    assert.deepEqual(errors,[]);
    console.log('Player Record: '+width+'px, actual stats, sealed portrait, bio save/reload, estate navigation, no wallet or mint changes.');
    await context.close();
  }
} finally { if(browser) await browser.close(); await app.close(); }

