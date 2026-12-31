const { strict: assert } = require('node:assert');
const { JSDOM } = require('jsdom');
const { buildSync } = require('esbuild');
const React = require('react');
const { createRoot } = require('react-dom/client');
const { test } = require('node:test');

test('Decky settings, capture, price, re-query, closing and stale callbacks', async () => {
  const dom = new JSDOM('<div id="panel"></div><div id="modal"></div>', {url: 'https://localhost'});
  global.window = dom.window;
  global.document = dom.window.document;
  const el = React.createElement;
  const panel = createRoot(document.querySelector('#panel'));
  const modal = createRoot(document.querySelector('#modal'));
  const events = new Map();
  const calls = [];
  const id = 0x90000001;
  let running, side = false, stale, presses = 0, started = 0;
  let clock = 1000;
  const menu = {IsAnySideMenuVisible: () => side, GetQuickAccessTab: () => side ? 999 : null};
  window.SteamUIStore = { MainRunningAppID: id, GetFocusedWindowInstance: () => ({MenuStore: menu}) };
  global.appStore = {GetAppOverviewByAppID: () => ({BIsRunning: () => false})};
  global.SteamClient = {GameSessions: {RegisterForAppLifetimeNotifications: cb => {
    running = cb;
    return {unregister: () => { running = undefined; }};
  }}};
  const api = {
    addEventListener: (k, fn) => events.set(k, fn),
    removeEventListener: (k, fn) => { assert.equal(events.get(k), fn); events.delete(k); },
    toaster: {toast: msg => calls.push(['toast', msg.body])},
    callable: name => async (...args) => {
      calls.push([name, ...args]);
      if (name === 'exiledeck_bind') return true;
      if (name === 'exiledeck_leagues') return ['Test League', 'Standard'];
      if (name === 'exiledeck_capture') {
        assert.equal(side, false);
        if (++presses === 2) return new Promise(resolve => { stale = resolve; });
        return {serial: 1, item: {label: '시험용 반지', baseLabel: '황금 반지', rarity: 'Rare',
          selected: [0], mods: [{label: '생명력 최대치 +80', minimum: 64}]}};
      }
      if (name === 'exiledeck_price') {
        assert.equal(side, true);
        return {rows: [{currency: '카오스 오브', amount: 3}],
          groups: [{currency: '카오스 오브', count: 1, low: 3, median: 3}]};
      }
      throw Error(name);
    },
  };
  const block = ({children}) => el('section', null, children);
  const button = ({children, onClick, disabled}) => el('button', {onClick, disabled}, children);
  const ui = {
    Navigation: {OpenQuickAccessMenu: tab => { assert.equal(tab, 999); side = true; }, CloseSideMenus: () => {side = false;}},
    PanelSection: block, PanelSectionRow: block, ModalRoot: block, DialogButton: button, ButtonItem: button,
    ToggleField: ({checked, label, onChange, disabled}) => el('button', {disabled, onClick: () => onChange(!checked)}, label),
    DropdownItem: ({rgOptions, selectedOption, onChange}) => el('select', {value:selectedOption,
      onChange: e => onChange({data:e.target.value})}, ...rgOptions.map(o => el('option', {value:o.data}, o.label))),
    showModal(element, parent, opts) {
      assert.equal(parent, undefined);
      assert.equal(opts.bNeverPopOut, true);
      const Close = () => { modal.render(null); opts.fnOnClose(); };
      modal.render(React.cloneElement(element, {closeModal:Close}));
      return {Close};
    },
  };
  const code = buildSync({entryPoints:['src/exileDeck.tsx'], bundle:true, write:false, platform:'node',
    format:'cjs', jsx:'automatic', packages:'external'}).outputFiles[0].text;
  const mod = {exports:{}};
  new Function('module','require','performance',code)(mod,
    name => name === '@decky/ui' ? ui : name === '@decky/api' ? api : require(name), {now:()=>clock});
  const wait = async fn => {
    for(let i=0;i<70;i++) { await new Promise(r=>setTimeout(r,8)); if(fn())return; }
    assert.fail(document.body.textContent + JSON.stringify(calls));
  };
  const click = text => [...document.querySelectorAll('button')].find(b=>b.textContent.includes(text)).click();
  const change = (i,value) => { const select=document.querySelectorAll('select')[i];select.value=value;
    select.dispatchEvent(new window.Event('change',{bubbles:true})); };
  const fire = k => {clock+=400; events.get('exiledeck_button')(k);};
  const stop = mod.exports.startOverlay(async () => {started++;return id;});
  panel.render(el(mod.exports.PriceSettings));
  await wait(()=>document.querySelector('button'));
  assert.equal(started,0); assert.equal(events.size,0);
  click('한글 시세 조회');
  await wait(()=>events.size && document.querySelector('select'));
  assert.equal(document.querySelector('select').value,'L5');
  assert.deepEqual(calls[0], ['exiledeck_bind','L5']);
  click('리그 목록');
  await wait(()=>document.body.textContent.includes('Test League'));
  change(1,'Test League'); change(0,'R5');
  await wait(()=>calls.at(-1)[1] === 'R5');
  assert.equal(window.localStorage.getItem('poe.exiledeck.key'),'R5');
  side = true; fire('R5'); side = false; fire('L5');
  assert.equal(presses,0);
  fire('R5');
  await wait(()=>document.querySelector('#modal').textContent.includes('중앙값 3'));
  assert.deepEqual(calls.at(-1), ['exiledeck_price',1,'Test League',[0]]);
  click('생명력');
  await wait(()=>document.body.textContent.includes('조건이 변경'));
  assert(!document.body.textContent.includes('중앙값 3'));
  click('다시 조회');
  await wait(()=>document.body.textContent.includes('중앙값 3'));
  assert.deepEqual(calls.at(-1), ['exiledeck_price',1,'Test League',[]]);
  assert.equal(presses,1);
  click('닫기');
  await wait(()=>!side && !document.querySelector('#modal').textContent);
  fire('R5');
  await wait(()=>stale);
  running({unAppID:id|0,bRunning:false});
  stale({serial:2,item:{}});
  await wait(()=>!events.size);
  assert(!side);
  running({unAppID:id|0,bRunning:true});
  await wait(()=>events.size);
  fire('R5');
  await wait(()=>side);
  fire('R5');
  await wait(()=>!side);
  stop();
  assert.equal(events.size,0);assert.equal(running,undefined);
  assert(!calls.some(c=>c[0]==='toast'));
  modal.unmount();panel.unmount();dom.window.close();
});
