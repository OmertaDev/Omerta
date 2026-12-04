import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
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
  for(const [width,javaScriptEnabled] of [[390,true],[1440,true],[390,false]]){
    const context=await browser.newContext({viewport:{width,height:width===390?844:960},javaScriptEnabled,
      reducedMotion:'reduce',serviceWorkers:'block'});
    await context.route('**/*',route=>route.request().url().startsWith(origin+'/')?route.continue():route.abort());
    if(javaScriptEnabled) await context.grantPermissions(['clipboard-read','clipboard-write'],{origin});
    const page=await context.newPage(), writes=[], errors=[];
    page.setDefaultTimeout(8500);
    page.on('request',request=>{if(!['GET','HEAD'].includes(request.method()))writes.push(request.url());});
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(origin+'/play');
    const routes=page.getByRole('navigation',{name:'Choose your setup route'});
    assert.equal(await routes.getByRole('link').count(),3);
    const heading=page.getByRole('heading',{name:'Connect an AI player',exact:false});
    await heading.waitFor();
    if(javaScriptEnabled){
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      if(process.env.OMERTA_AGENT_SETUP_CAPTURE) await page.screenshot({path:process.env.OMERTA_AGENT_SETUP_CAPTURE+'-'+width+'.png',animations:'disabled'});
    }
    await routes.getByRole('link',{name:'Use another MCP host',exact:false}).press('Enter');
    await page.waitForURL(origin+'/play#other-hosts');
    await page.getByRole('heading',{name:'Other hosts and models'}).waitFor();
    await routes.getByRole('link',{name:'Set up Claude Desktop',exact:false}).click();
    await page.waitForURL(origin+'/play#claude-setup');
    const mcp=page.locator('#config');
    assert.equal(JSON.parse(await mcp.textContent()).mcpServers.omerta.command,'npx');
    if(javaScriptEnabled){
      await page.getByRole('button',{name:'Copy MCP configuration',exact:true}).click();
      await page.getByRole('status').getByText('Configuration copied to the clipboard.').waitFor();
      assert.equal((await page.evaluate(()=>navigator.clipboard.readText())).replaceAll('\r\n','\n'),await mcp.textContent());
      await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
        writeText:()=>Promise.reject(new Error('Fixture denied clipboard access'))
      }}));
      const prompt=page.locator('#starter-prompt');
      await page.getByRole('button',{name:'Copy your first agent prompt'}).press('Enter');
      await page.getByText('Clipboard access was blocked.',{exact:false}).waitFor();
      assert.equal(await page.evaluate(()=>getSelection().toString()),await prompt.textContent());
    }else{
      assert.equal(await page.getByRole('button',{name:'Copy MCP configuration',exact:true}).count(),0);
      await mcp.waitFor();
    }
    await routes.getByRole('link',{name:'Build with the API',exact:false}).click();
    await page.waitForURL(origin+'/agents');
    assert.deepEqual(errors,[]);
    assert.deepEqual(writes,[]);
    await context.close();
    console.log(width+'px JS='+javaScriptEnabled+': real setup links and copy outcomes, no account or connector execution');
  }
}finally{ await browser?.close(); await app.close(); }
