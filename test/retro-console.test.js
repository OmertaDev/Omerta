
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const file = name => new URL('../public/' + name, import.meta.url);
test('the existing game loads the optional skin after the default styles', () => {
 const html = fs.readFileSync(file('index.html'),'utf8');
 assert.match(html, /strategy-atmosphere\.css[^>]+>[\s\S]*href="\/retro-console\.css/);
 assert.match(html, /src="\/retro-console\.js/);
 assert.match(html, /window\.createOmertaRetroConsole/);
});
test('a signed-in player can reach every native screen without a new action or API', () => {
 const html = fs.readFileSync(file('index.html'),'utf8');
 const ids = html.match(/const TABS = Object\.fromEntries\(\[([^\]]+)\]/)[1].match(/'[a-z]+'/g).map(s=>s.slice(1,-1));
 class El {
  constructor(tag){this.tag=tag;this.dataset={};this.children=[];this.attributes={};this.hidden=false;}
  append(...els){this.children.push(...els);}
  prepend(...els){this.children.unshift(...els);}
  remove(){this.removed=true;}
  setAttribute(k,v){this.attributes[k]=v;}
  removeAttribute(k){delete this.attributes[k];}
  addEventListener(k,fn){this[k]=fn;}
  querySelector(sel){return this.children.find(n=>sel==='summary'&&n.tag==='summary')||null;}
 }
 const root=new El('html'),screen=new El('main'),top=new El('header'),sidebar=new El('aside');
 const doc={documentElement:root,createElement:tag=>new El(tag),getElementById:id=>({'screen-main':screen,'city-sidebar':sidebar,'top':top}[id]||null)};
 const labels=Object.fromEntries(ids.map(id=>[id,'Screen '+id]));
 const w={}, calls=[];const state={me:null,tabs:labels,currentTab:'start'};
 vm.runInNewContext(fs.readFileSync(file('retro-console.js'),'utf8'),{window:w,document:doc,URLSearchParams,location:{search:'?ui=retro'}});
 const layout=w.createOmertaRetroConsole({getState:()=>state,navigate:id=>calls.push(id)});
 layout.render();assert.equal(top.children.length,0,'guest has no shortcut into the signed-in game');
 state.me={id:'character-1'};layout.render();layout.render();
 assert.equal(top.children.length,1,'one directory despite rerenders');
 const directory=top.children[0];assert.equal(directory.id,'retro-city-directory');
 const list=directory.children.find(x=>x.tag==='nav');
 const buttons=list.children.flatMap(g=>g.children.filter(b=>b.tag==='button'));
 assert.equal(buttons.length,ids.length);
 assert.deepEqual([...buttons.map(b=>b.dataset.retroTab)].sort(),[...ids].sort());
 for(const b of buttons){b.click();assert.equal(calls.at(-1),b.dataset.retroTab);}
 assert.equal(buttons.filter(b=>b.attributes['aria-current']==='page').length,1);
 state.currentTab='map';layout.render();assert.equal(screen.dataset.retroSurface,'map');
 assert.equal(buttons.find(b=>b.dataset.retroTab==='map').attributes['aria-current'],'page');
 assert.equal(buttons.find(b=>b.dataset.retroTab==='streets').dataset.retroStarter,'true','starter screens carry starter cue at level 1-3');
 assert.equal(buttons.find(b=>b.dataset.retroTab==='deck').dataset.retroStarter,undefined,'advanced screens omit starter cue');
 state.me={id:'character-1',level:4};layout.render();
 assert.equal(buttons.find(b=>b.dataset.retroTab==='streets').dataset.retroStarter,undefined,'starter cues retire once past level 3');
 state.me=null;layout.render();assert.equal(directory.hidden,true);
});
test('default route activates retro mode while explicit classic mode retains the existing shell', () => {
 const source=fs.readFileSync(file('retro-console.js'),'utf8');
 for(const search of ['', '?ui=retro']){
  const root={dataset:{}};
  const w={};vm.runInNewContext(source,{window:w,document:{documentElement:root,getElementById:()=>null},URLSearchParams,location:{search}});
  const m=w.createOmertaRetroConsole({getState:()=>({me:null,tabs:{},currentTab:'start'}),navigate:()=>assert.fail()});
  m.render();assert.equal(root.dataset.omertaSkin,'retro');
 }
 const classicRoot={dataset:{}};
 const cw={};vm.runInNewContext(source,{window:cw,document:{documentElement:classicRoot},URLSearchParams,location:{search:'?ui=classic'}});
 const cm=cw.createOmertaRetroConsole({getState:()=>{throw new Error('classic path must leave gameplay alone')},navigate:()=>assert.fail()});
 cm.render();assert.equal(classicRoot.dataset.omertaSkin,undefined);
});


test('the retro district board routes to existing Deed discovery and offers a named building picker', () => {
 const html = fs.readFileSync(file('index.html'),'utf8');
 assert.ok(html.includes('data-retro-deed-district'), 'districts need a property link');
 assert.ok(html.includes("picker.id = 'retro-deed-building'"), 'property map needs a non-coordinate picker');
 assert.ok(html.includes("deedPropertyFocus = { district: button.dataset.retroDeedDistrict, buildingId: null }"));
 assert.ok(html.includes("if (building) showProperty(building)"));
});

test('retro console exposes Classic fallback switcher and honors deep-linked tabs', () => {
 const html = fs.readFileSync(file('index.html'),'utf8');
 const js = fs.readFileSync(file('retro-console.js'),'utf8');
 assert.ok(html.includes("hashTab") && html.includes("deepTab"), 'index.html honors deep-linked tabs on boot');
 assert.ok(js.includes("retro-switch-classic"), 'retro-console.js exposes Classic UI fallback switcher');
 assert.ok(js.includes("popstate") && js.includes("hashchange"), 'retro-console.js wires browser history navigation');
});

test('retro hardware polish exposes theme presets, LED vitals, quick deck, windowshade racks, and shortcuts', () => {
 const js = fs.readFileSync(file('retro-console.js'),'utf8');
 const css = fs.readFileSync(file('retro-console.css'),'utf8');
 const loader = fs.readFileSync(file('landing-loader.js'),'utf8');
 assert.ok(loader.includes('omerta_retro_theme'), 'landing loader syncs saved retro theme on boot');
 assert.ok(js.includes('retro-theme-picker') && js.includes('retro-command-dock'), 'theme picker and quick deck present');
 assert.ok(js.includes('retro-led-bar') && js.includes('retro-delta'), 'segmented LED vitals and live deltas present');
 assert.ok(js.includes('retro-rack-bar') && js.includes('retro-shade-btn'), 'Winamp rack titlebar and windowshade toggle present');
 assert.ok(js.includes('retro-keys-dialog') && js.includes('retro-remedy-bar'), 'keyboard shortcuts dialog and blocker remedies present');
 assert.ok(css.includes('data-retro-theme="winamp"') && css.includes('data-retro-theme="amber"'), 'Winamp Steel and CRT Amber CSS themes present');
});
