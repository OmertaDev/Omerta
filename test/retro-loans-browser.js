import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Use disposable in-game loan data.');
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
    const {character}=await api('GET','/v1/me',token);
    await app.pool.query('UPDATE characters SET cash=25000 WHERE id=$1',[character.id]);
    return token;
  };
  browser=await chromium.launch({executablePath,headless:true});
  for(const width of [390,1440]){
    const lender=await create('Loan Lender '+width), borrower=await create('Loan Borrower '+width);
    const offer=await api('POST','/v1/loans',lender,{amount:5000,rate:0.2,hours:24});
    const visit=async(token,skin='retro')=>{
      const context=await browser.newContext({viewport:{width,height:width===390?844:1000},reducedMotion:'reduce',serviceWorkers:'block'});
      await context.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort());
      await context.addInitScript(token=>{
        localStorage.setItem('omerta_token',token);localStorage.setItem('omerta_tour2','1');localStorage.setItem('omerta_welcomed','1');
      },token);
      const page=await context.newPage(),errors=[],posts=[];
      page.setDefaultTimeout(12000);
      page.on('pageerror',e=>errors.push(e.message));
      page.on('request',r=>{ if(r.method()==='POST') posts.push(new URL(r.url()).pathname); });
      const open=async()=>{
        const dir=page.locator('#retro-city-directory');
        await dir.locator('summary').waitFor();
        const modal=page.locator('.modal-bg[data-managed-dialog]:visible').first();
        if(await modal.count()){ await page.keyboard.press('Escape'); await modal.waitFor({state:'hidden'}); }
        await dir.locator('summary').click();
        await dir.locator('[data-retro-tab="loans"]').click();
      }
      await page.goto(origin+'/?ui='+skin);
      await open();
      await page.locator('#tab-loans.on').waitFor({state:'attached'});
      return {context,page,errors,posts,open,panel:page.getByRole('region',{name:'Credit Ledger'})};
    };
    const debtor=await visit(borrower);
    const {page,panel,posts}=debtor;
    await panel.waitFor({timeout:6000});
    const reading=(panel,key,value)=>panel.locator('[data-retro-loan-'+key+']').getByText(value,{exact:true}).waitFor();
    await reading(panel,'debt','$0');
    const preview=page.locator('[data-loantake="'+offer.id+'"]');
    await panel.getByRole('button',{name:'Browse offers',exact:true}).press('Enter');
    assert(await page.locator('#retro-loan-offers').evaluate(e=>e===document.activeElement));
    assert.deepEqual(posts,[]);
    const action=async(page,control,path)=>{
      const done=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname===path);
      await control.click();
      const reply=await done;
      assert.equal(reply.status(),200,await reply.text());
    };
    await action(page,preview,'/v1/loans/'+offer.id+'/take');
    await reading(panel,'debt','$6,000');
    const body=async token=>api('GET','/v1/loans',token);
    assert((await body(borrower)).active.some(row=>row.id===offer.id&&row.role==='borrower'&&row.owed===6000));
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
    const to=process.env.OMERTA_LOANS_CAPTURE;
    if(to)await panel.screenshot({path:to+'-'+width+'.png',animations:'disabled'});
    const creditor=await visit(lender);
    await reading(creditor.panel,'receivable','$6,000');
    assert((await body(lender)).active.some(row=>row.id===offer.id&&row.role==='lender'&&row.owed===6000));
    assert(!(await creditor.page.locator('[data-loando="repay:'+offer.id+'"]').count()));
    await panel.getByRole('button',{name:'View your book',exact:true}).press('Enter');
    assert(await page.locator('#retro-loan-book').evaluate(e=>e===document.activeElement));
    const repay=page.locator('[data-loando="repay:'+offer.id+'"]');
    await action(page,repay,'/v1/loans/'+offer.id+'/repay');
    await reading(panel,'debt','$0');
    assert(!(await body(borrower)).active.some(row=>row.id===offer.id));
    assert(!(await body(lender)).active.some(row=>row.id===offer.id));
    await page.reload();
    await debtor.open();
    await panel.waitFor();
    await reading(panel,'debt','$0');
    assert.deepEqual(posts,['/v1/loans/'+offer.id+'/take','/v1/loans/'+offer.id+'/repay']);
    assert.deepEqual(creditor.posts,[]);
    assert.deepEqual([...debtor.errors,...creditor.errors],[]);
    await page.goto(origin+'/?ui=classic');
    await page.locator('html:not([data-omerta-skin="retro"])').waitFor({state:'attached'});
    await page.locator('#screen-main').waitFor();
    await page.locator('#tab-control-loans').evaluate(el=>el.click());
    await page.locator('#tab-loans.on #ln-offer').waitFor();
    assert.equal(await page.locator('.retro-credit-ledger').count(),0);
    await debtor.context.close();
    await creditor.context.close();
    console.log('Credit Ledger '+width+'px: real offer, borrower and lender views, repayment, reload, no duplicate write, classic intact.');
  }
} finally { if(browser) await browser.close(); await app.close(); }
