import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Use the isolated browser fixture only');
const app=await buildServer();
let browser;
try {
  const guest=await app.inject({method:'POST',url:'/v1/auth/guest'});
  const token=guest.json().token; assert(token);
  const player=await app.inject({method:'POST',url:'/v1/character',headers:{authorization:'Bearer '+token},payload:{name:'Walk Test Player'}});
  assert.equal(player.statusCode,200);
  await app.listen({host:'127.0.0.1',port:0});
  const origin='http://127.0.0.1:'+app.server.address().port;
  const executablePath=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium'].find(p=>p&&fs.existsSync(p));
  assert(executablePath);
  browser=await chromium.launch({executablePath,headless:true});
  const ctx=await browser.newContext({viewport:{width:Number(process.env.RETRO_WALK_WIDTH)||390,height:844},serviceWorkers:'block',reducedMotion:'reduce'});
  await ctx.route('**/*',route=>route.request().url().startsWith(origin+'/')?route.continue():route.abort());

  const sent=[];
  await ctx.route('**/city-scene.js?*',async route=>{
    const response=await route.fetch();
    const script=await response.text();
    const probe=";(()=>{const original=OmertaCityScene.mount;OmertaCityScene.mount=(host,options)=>{const scene=original(host,options.district.id==='docks'?{...options,position:{x:1758,y:68}}:options);window.__walk=scene;return scene;};})();";
    await route.fulfill({response,body:script+probe});
  });
  await ctx.route('**/v1/travel/canal',async route=>{
    sent.push(route.request().headers()['idempotency-key']);
    if(sent.length===1) {
      const committed=await route.fetch();
      assert.equal(committed.status(),200);
      return route.abort('failed');
    }
    return route.continue();
  });

  await ctx.addInitScript(token=>{
    localStorage.setItem('omerta_token',token);
    localStorage.setItem('omerta_tour2','1');
    localStorage.setItem('omerta_welcomed','1');
  },token);
  const page=await ctx.newPage(), errors=[]; page.setDefaultTimeout(11000);
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(origin+'/?ui=retro');
  const dir=page.locator('#retro-city-directory');
  const open=async id=>{
    await dir.locator('summary').click();
    await dir.locator('[data-retro-tab="'+id+'"]').click();
    await page.locator('#tab-'+id+'.on').waitFor();
  };
  await open('map');
  await page.getByRole('button',{name:'Walk the city',exact:true}).click({timeout:3500});
  const walk=page.getByRole('region',{name:'City walk'});
  await walk.locator('canvas').waitFor({timeout:10000});
  await walk.getByText('The Docks',{exact:true}).first().waitFor();

  const ledger=async()=> (await app.pool.query(
    "SELECT currency,amount::text FROM transactions WHERE character_id=$1 AND reason='travel'",[player.json().id])).rows;
  const snapshot=async()=> (await app.inject({method:'GET',url:'/v1/me',headers:{authorization:'Bearer '+token}})).json().character;
  const before=await snapshot();
  const move=async()=>{
    await walk.locator('canvas').focus();
    await page.keyboard.down('ArrowRight');
    try { await page.getByRole('heading',{name:/^Ride to Canal Row/}).waitFor({timeout:5000}); }
    finally { await page.keyboard.up('ArrowRight'); }
  };
  await move();
  await page.getByRole('button',{name:'Stay here',exact:true}).click();
  await page.getByRole('heading',{name:/^Ride to Canal Row/}).waitFor({state:'hidden'});
  assert.equal(sent.length,0); assert.deepEqual(await ledger(),[]);
  assert.equal((await snapshot()).loc,'docks');
  await move();
  const confirm=page.getByRole('button',{name:'Pay $250',exact:true});
  await confirm.click();
  await walk.getByRole('button',{name:'Recover the same crossing'}).waitFor({timeout:6500}).catch(async err=>{console.log(JSON.stringify({sent:sent.length,loc:(await snapshot()).loc,ledger:await ledger(),status:await walk.getByRole('status').allTextContents(),errors}));throw err;});
  assert.equal(sent.length,1); assert(sent[0]);
  assert.equal((await snapshot()).loc,'canal');
  assert.equal(await page.evaluate(()=>window.__walk.getState().region.id),'docks');
  await walk.getByRole('button',{name:'Close city walk'}).press('Enter');
  await open('streets'); await open('map');
  await page.getByRole('button',{name:'Walk the city',exact:true}).click();
  const recover=walk.getByRole('button',{name:'Recover the same crossing'});
  await recover.waitFor();
  await walk.locator('canvas').waitFor();
  assert.equal(await page.evaluate(()=>window.__walk.getState().region.id),'docks');
  const stored=()=>page.evaluate(()=>Object.keys(sessionStorage).filter(k=>k.startsWith('omerta.walk.pending:')).map(k=>JSON.parse(sessionStorage.getItem(k))));
  const pending=await stored(); assert.equal(pending.length,1); assert.equal(pending[0].key,sent[0]); assert.equal(Object.hasOwn(pending[0],'token'),false);
  await page.reload();
  await open('map');
  await page.getByRole('button',{name:'Walk the city',exact:true}).click();
  await recover.waitFor({timeout:6500});
  await walk.locator('canvas').waitFor();
  assert.equal(await page.evaluate(()=>window.__walk.getState().region.id),'docks',
    'An unconfirmed fare keeps the starting pose after a same-tab reload.');
  await recover.click();
  await walk.getByText('Arrived in Canal Row.',{exact:true}).waitFor();
  await page.waitForFunction(()=>window.__walk.getState().region?.id==='canal' && window.__walk.getState().position?.x+window.__walk.getState().world.origin.x>=2560);
  if(process.env.RETRO_WALK_CAPTURE) await walk.screenshot({path:process.env.RETRO_WALK_CAPTURE+'-canal.png',animations:'disabled'});
  assert.equal(sent.length,2); assert.equal(sent[0],sent[1]); assert.deepEqual(await stored(),[]);
  assert.deepEqual(await ledger(),[{currency:'cash',amount:'-250'}]);
  assert.equal(Number(before.cash)-Number((await snapshot()).cash),250);

  await walk.getByRole('button',{name:'Close city walk'}).press('Enter');
  await walk.waitFor({state:'hidden'});
  await open('streets');
  await open('map');
  assert.equal(await walk.count(),0);
  assert.deepEqual(errors,[]);
  console.log('Native retro city walk: declined without request; committed once; lost response recovered with the same key after navigation and reload; exact seam arrival and one fare.');
} finally { if(browser) await browser.close(); await app.close(); await app.pool.end(); }

