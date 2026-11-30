import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Use disposable in-game market data.');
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
    assert.equal(r.statusCode,200,url+' '+r.body);
    return r.json();
  };
  const create=async name=>{
    const {token}=await api('POST','/v1/auth/guest');
    await api('POST','/v1/character',token,{name});
    const view=async()=>(await api('GET','/v1/me',token)).character;
    const {id}=await view();
    await app.pool.query("UPDATE characters SET cash=50000,loc='docks' WHERE id=$1",[id]);
    return {token,id,view};
  };
  browser=await chromium.launch({executablePath,headless:true});
  for(const width of [390,1440]){
    const seller=await create('Exchange Seller '+width), buyer=await create('Exchange Buyer '+width), good='gin';
    await app.pool.query('INSERT INTO character_cargo(character_id,good_id,qty) VALUES ($1,$2,10)',[seller.id,good]);
    const listing=await api('POST','/v1/market',seller.token,{goodId:good,qty:8,price:500});
    const visit=async(actor,skin='retro')=>{
      const context=await browser.newContext({viewport:{width,height:width===390?844:1000},reducedMotion:'reduce',serviceWorkers:'block'});
      await context.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort());
      await context.addInitScript(token=>{
        localStorage.setItem('omerta_token',token);localStorage.setItem('omerta_tour2','1');localStorage.setItem('omerta_welcomed','1');
      },actor.token);
      const page=await context.newPage(),errors=[],posts=[];
      page.setDefaultTimeout(12000);
      page.on('pageerror',e=>errors.push(e.message));
      page.on('request',r=>{ if(r.method()==='POST') posts.push(new URL(r.url()).pathname); });
      const open=async()=>{
        const selector=skin==='retro'?'#retro-city-directory summary':'#screen-main';
        await page.locator(selector).waitFor();
        const modal=page.locator('.modal-bg[data-managed-dialog]:visible').first();
        if(await modal.count()){ await page.keyboard.press('Escape'); await modal.waitFor({state:'hidden'}); }
        if(skin==='retro'){
          await page.locator(selector).click();
          await page.locator('[data-retro-tab="market"]').click();
        } else await page.locator('#tab-control-market').evaluate(el=>el.click());
        await page.locator('#tab-market.on #market-kind').waitFor();
      };
      await page.goto(origin+'/?ui='+skin);
      await open();
      return {context,page,errors,posts,open,panel:page.getByRole('region',{name:'Black Market Exchange'})};
    };
    const customer=await visit(buyer);
    const {page,panel}=customer;
    await panel.waitFor({timeout:6000});
    const data=async key=>(await panel.locator('[data-retro-market-'+key+']').innerText()).trim();
    assert.equal(await data('district'),'Docks');
    assert.equal(await data('shown'),'1');
    await panel.getByRole('button',{name:'Browse listings',exact:true}).press('Enter');
    assert(await page.locator('#market-kind').evaluate(e=>e===document.activeElement));
    assert.deepEqual(customer.posts,[]);
    await page.locator('#market-kind').selectOption('car');
    await panel.locator('[data-retro-market-shown]').getByText('0',{exact:true}).waitFor();
    await page.getByText('No listings match these filters.',{exact:true}).waitFor();
    await page.locator('#market-kind').selectOption('good');
    await panel.locator('[data-retro-market-shown]').getByText('1',{exact:true}).waitFor();
    const qty=page.locator('[data-gqty="'+listing.id+'"]'),buy=page.locator('[data-gbuy="'+listing.id+'"]');
    await qty.fill('1.5');
    assert(await buy.isDisabled());
    await qty.fill('2');
    await page.locator('#quote-'+listing.id).getByText(/Total debit \$1,000/).waitFor();
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
    const to=process.env.OMERTA_MARKET_CAPTURE;
    if(to) {
      await page.locator('.retro-market-results .cdt').first().getByText(/\d/).waitFor();
      await panel.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}));
      await page.screenshot({path:to+'-'+width+'.png',animations:'disabled'});
    }
    const beforeBuyer=await buyer.view(), beforeSeller=await seller.view();
    const board=await api('GET','/v1/market',buyer.token);
    const act=async(page,button,path)=>{
      const done=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname===path);
      await button.click();
      const response=await done;
      assert.equal(response.status(),200,await response.text());
    };
    const buyPath='/v1/market/'+listing.id+'/buy';
    await act(page,buy,buyPath);
    await page.locator('#operation-feed .operation-receipt--success').waitFor({state:'attached'});
    assert.equal((await buyer.view()).cargo[good],2);
    assert.equal((await buyer.view()).cash,beforeBuyer.cash-1000);
    assert.equal((await seller.view()).cash,beforeSeller.cash+1000-Math.ceil(1000*board.levers.takeBps/10000));
    await customer.context.close();

    const merchant=await visit(seller);
    const cancel='/v1/market/'+listing.id+'/cancel';
    await act(merchant.page,merchant.page.locator('[data-cancel="'+listing.id+'"]'),cancel);
    assert.equal((await seller.view()).cargo[good],8);
    assert(!(await api('GET','/v1/market',seller.token)).listings.some(x=>x.id===listing.id));
    assert.deepEqual(customer.posts,[buyPath]);
    assert.deepEqual(merchant.posts,[cancel]);
    assert.deepEqual([...customer.errors,...merchant.errors],[]);
    await merchant.context.close();

    const classic=await visit(buyer,'classic');
    assert.equal(await classic.panel.count(),0);
    await classic.context.close();
    console.log('Black Market Exchange '+width+'px: filtered board, native quote, partial buy, receipt and cargo, seller net and cancel return, classic intact.');
  }
} finally { if(browser) await browser.close(); await app.close(); }
