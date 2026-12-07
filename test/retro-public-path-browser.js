import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { PATH_QUIZ_QUESTIONS } from '../src/path-funnel.ts';
import { buildServer } from './server-fixture.js';

assert(!process.env.DATABASE_URL,'Disposable fixture only');
const app=await buildServer();
let browser;
try {
  await app.listen({host:'127.0.0.1',port:0});
  const origin='http://127.0.0.1:'+app.server.address().port;
  const executablePath=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','/usr/bin/chromium'].find(p=>p&&fs.existsSync(p));
  assert(executablePath,'Chromium required');
  browser=await chromium.launch({executablePath,headless:true});
  for(const [width,javaScriptEnabled] of [[390,true],[1440,true],[390,false]]) {
    const context=await browser.newContext({viewport:{width,height:width===390?844:960},javaScriptEnabled,reducedMotion:'reduce',serviceWorkers:'block'});
    const posts=[], errors=[];
    await context.route('**/*',route=>{
      const req=route.request();
      if(!req.url().startsWith(origin+'/'))return route.abort();
      if(req.method()==='POST'){
        assert.equal(req.url(),origin+'/v1/path-quiz');
        posts.push(req.postDataJSON());
        if(width===390&&posts.length===1)return route.fulfill({status:503,body:'Local one-off failure'});
      }
      return route.continue();
    });
    const page=await context.newPage();
    page.setDefaultTimeout(9000);
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(origin+'/path');
    const compare=page.getByRole('navigation',{name:'Compare all six Paths'});
    assert.equal(await compare.getByRole('link').count(),6,'All six real dossiers are reachable before answering, even without JavaScript');
    if(!javaScriptEnabled){
      assert.equal(await page.locator('#path-quiz').isVisible(),false,'Do not show a dead quiz frame with scripting off');
      await compare.getByRole('link',{name:/The Ledger/}).press('Enter');
      await page.waitForURL(origin+'/path/ledger');
      await page.getByText('Trade-good sale value',{exact:true}).waitFor();
      assert.deepEqual(posts,[]);
    }else{
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      if(process.env.OMERTA_PATH_CAPTURE) await page.screenshot({path:process.env.OMERTA_PATH_CAPTURE+'-quiz-'+width+'.png',animations:'disabled'});
      const form=page.locator('#path-quiz');
      const pick=(step)=>form.locator('[data-option="'+PATH_QUIZ_QUESTIONS[step].options.find(o=>o.lead==='ledger').id+'"]');
      await pick(0).press('Enter');
      assert(await form.getByRole('heading').evaluate(el=>document.activeElement===el),'Keyboard focus moves to the next decision');
      await form.getByRole('button',{name:/Previous decision/}).press('Enter');
      assert.equal(await pick(0).getAttribute('aria-pressed'),'true','Previous remains selected when revisiting a decision');
      assert.equal(posts.length,0,'Quiz does not post during the earlier decisions');
      for(let i=0;i<7;i++)await pick(i).press('Enter');
      if(width===390){
        await form.getByRole('alert').waitFor();
        assert(await pick(6).evaluate(el=>document.activeElement===el),'Retry restores focus to the final selected option');
        await pick(6).press('Enter');
      }
      await page.waitForURL(/\/path\/ledger\?secondary=/);
      await page.getByRole('heading',{name:'You are The Ledger'}).waitFor();
      await page.getByText('Trade-good sale value',{exact:true}).waitFor();
      await page.locator('[data-secondary][data-visible=true]').waitFor();
      assert.equal(posts.length,width===390?2:1);
      assert.equal(Object.keys(posts.at(-1).answers).length,7);
      if(width===390)assert.deepEqual(posts[0],posts[1],'Retry keeps all seven actual answers');
      if(process.env.OMERTA_PATH_CAPTURE) await page.screenshot({path:process.env.OMERTA_PATH_CAPTURE+'-result-'+width+'.png',animations:'disabled'});
      await page.getByRole('navigation',{name:'Compare the other Paths'}).getByRole('link',{name:/The Wheel/}).click();
      await page.waitForURL(origin+'/path/wheel');
      await page.getByText('Convoy travel time',{exact:true}).waitFor();
      await page.goto(origin+'/path/wheel?secondary=constructor');
      assert.equal(await page.locator('[data-secondary]').isVisible(),false,'Unknown comparison slugs do not render a second path');
    }
    assert.deepEqual(errors,[]);
    await context.close();
    console.log(width+'px JS='+javaScriptEnabled+': real Paths, rules and completion checks passed');
  }
}finally{ await browser?.close(); await app.close(); }
