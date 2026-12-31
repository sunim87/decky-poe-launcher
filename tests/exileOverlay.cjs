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
  window.localStorage.setItem('poe.exiledeck.league','Old League');
  const el = React.createElement;
  const panel = createRoot(document.querySelector('#panel'));
  const modal = createRoot(document.querySelector('#modal'));
  const events = new Map();
  const calls = [];
  const id = 0x90000001;
  let running, side = false, stale, presses = 0, started = 0, shuttingDown = false;
  let clock = 1000;
  const menu = {IsAnySideMenuVisible: () => side, GetQuickAccessTab: () => side ? 999 : null};
  window.SteamUIStore = { MainRunningAppID: id, GetFocusedWindowInstance: () => ({MenuStore: menu}) };
  global.appStore = {GetAppOverviewByAppID: () => ({BIsRunning: () => false})};
  global.SteamClient = {GameSessions: {RegisterForAppLifetimeNotifications: cb => {
    running = cb;
    return {unregister: () => { running = undefined; if (shuttingDown) throw Error('Steam disconnected'); }};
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
        const market = args[0] === 'auto' ? 'kakao' : args[0];
        if (presses === 5) return {serial: 1, market, item: {label:'신성한 오브', baseLabel:'신성한 오브',
          rarity:'Currency', selected:[], mods:[], stack:1}};
        if (presses === 7) return {serial: 7, market, item: {label:'시험용 목걸이',baseLabel:'황금 목걸이',rarity:'Rare',
          selected:[0], mods:[{id:'explicit.stat_3325883026',label:'1초마다 생명력 2.00 재생',minimum:1.6,roll:2,step:.01}]}};
        if (presses === 6) return {serial: 6, market, item: {label:'시험용 활',baseLabel:'대궁',rarity:'Rare',
          selected:[0], mods:[
            {id:'explicit.stat_3325883026',label:'1초마다 생명력 1.5 재생',minimum:1.2,roll:1.5},
            {id:'equipment.dps',label:'총 DPS 1212.5',minimum:970,roll:1212.5},
            {id:'equipment.total_augment_sockets',label:'소켓 2개',minimum:2,roll:2},
          ]}};
        return {serial: 1, market, item: {label: '시험용 반지', baseLabel: '황금 반지', rarity: 'Rare',
          selected: [0], mods: [
            {id: 'explicit.stat_3299347043', label: '생명력 최대치 +80', minimum: 64, roll: 80},
            {id: 'pseudo.pseudo_total_elemental_resistance', label: '총 원소 저항 +50%', minimum: 40, roll: 50},
            {id: 'type.ilvl', label: '아이템 레벨 82', minimum: 82, roll: 82},
          ]}};
      }
      if (name === 'exiledeck_price') {
        assert.equal(side, true);
        const now = Date.now() / 1000;
        if (presses === 5) return {exchange:{amount:2,total:2,currency:'신성한 오브',checkedAt:now-41}};
        return {checkedAt: now-5, matches: 1234, rows: [now-360, now-9100, now-172800, undefined].map((indexed,i) => ({currency:'카오스 오브',amount:i===3?123456:3,indexed})),
          groups: [{currency: '카오스 오브', count: 4, low: 3, median: 3}]};
      }
      throw Error(name);
    },
  };
  const block = ({children}) => el('section', null, children);
  const button = ({children, onClick, disabled, 'aria-label': label}) => el('button', {onClick, disabled, 'aria-label':label}, children);
  const ui = {
    Navigation: {OpenQuickAccessMenu: tab => { assert.equal(tab, 999); side = true; }, CloseSideMenus: () => {side = false;}},
    PanelSection: block, PanelSectionRow: block, ModalRoot: block, DialogButton: button, ButtonItem: button,
    ToggleField: ({checked, label, onChange, disabled}) => el('button', {disabled, onClick: () => onChange(!checked)}, label),
    DropdownItem: ({rgOptions, selectedOption, onChange}) => el('select', {value:selectedOption,
      onChange: e => onChange({data:e.target.value})}, ...rgOptions.map(o => el('option', {value:o.data}, o.label))),
    showModal(element, parent, opts) {
      assert.equal(parent, undefined);
      assert.equal(opts.bNeverPopOut, true);
      const Close = () => { modal.render(null); if (shuttingDown) throw Error('Modal disposed'); opts.fnOnClose(); };
      modal.render(el(React.StrictMode, null, React.cloneElement(element, {closeModal:Close})));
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
  const market = document.querySelectorAll('select')[1];
  assert.equal(market.value, 'auto');
  assert.deepEqual([...market.options].map(o => o.textContent), ['자동 선택','카카오','글로벌']);
  assert.deepEqual(calls[0], ['exiledeck_bind','L5']);
  click('리그 목록');
  await wait(()=>document.body.textContent.includes('Test League'));
  const leagueChoice = document.querySelectorAll('select')[2];
  assert.equal(leagueChoice.value,'Old League');
  assert(leagueChoice.selectedOptions[0].textContent.includes('목록에 없음'));
  assert.equal(window.localStorage.getItem('poe.exiledeck.league'),'Old League');
  change(2,'Test League'); change(0,'R5');
  await wait(()=>calls.at(-1)[1] === 'R5');
  assert(!leagueChoice.textContent.includes('Old League'));
  assert.equal(window.localStorage.getItem('poe.exiledeck.key'),'R5');
  side = true; fire('R5'); side = false; fire('L5');
  assert.equal(presses,0);
  fire('R5');
  await wait(()=>document.querySelector('#modal').textContent.includes('중앙값 3'));
  assert(document.querySelector('#modal').textContent.includes('카카오 거래소'));
  assert.match(document.querySelector('#modal').textContent,/가격 조회 .*최대 3분/);
  assert(document.body.textContent.includes('검색 1,234건 중 낮은 호가 4건 기준'));
  assert(document.body.textContent.includes('123,456 카오스 오브'));
  assert.deepEqual(calls.at(-2), ['exiledeck_capture','auto']);
  assert.equal(calls.filter(c => c[0] === 'exiledeck_price').length, 1);
  assert.deepEqual(calls.at(-1), ['exiledeck_price',1,'Test League',[0],[64,40,82]]);
  const beforeRepeat = calls.length;
  const appChecks = started;
  change(0, 'R5');
  change(1, 'auto');
  change(2, 'Test League');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(started, appChecks, 'selecting current settings should not rebind the hotkey');
  assert(side, 'selecting current settings should not dismiss the quote');
  running({unAppID:id|0,bRunning:true});
  running({unAppID:0,bRunning:true});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.slice(beforeRepeat), [],'duplicate Steam start reset the active item');
  for (const age of ['6분 전','2시간 전','2일 전','시간 미상']) assert(document.querySelector('#modal').textContent.includes(age));
  click('생명력');
  await wait(()=>document.body.textContent.includes('조건이 변경'));
  assert(!document.body.textContent.includes('중앙값 3'));
  assert(!document.body.textContent.includes('가격 조회'));
  const beforeUndo = calls.length;
  click('변경 취소');
  await wait(()=>document.body.textContent.includes('중앙값 3'));
  assert.equal(calls.length,beforeUndo);
  click('생명력');
  await wait(()=>document.body.textContent.includes('조건이 변경'));
  click('다시 조회');
  await wait(()=>document.body.textContent.includes('중앙값 3'));
  assert.deepEqual(calls.at(-1), ['exiledeck_price',1,'Test League',[],[64,40,82]]);
  const before = calls.length;
  click('전체 선택');
  await wait(()=>document.body.textContent.includes('검색 조건 3개'));
  const adjust = label => document.querySelector('button[aria-label="' + label + '"]');
  adjust('아이템 레벨 82 최소값 낮추기').click();
  await wait(()=>document.body.textContent.includes('≥ 81'));
  change(3,'90');
  await wait(()=>document.body.textContent.includes('≥ 72'));
  assert(document.body.textContent.includes('≥ 45'));
  adjust('생명력 최대치 +80 최소값 높이기').click();
  await wait(()=>document.body.textContent.includes('≥ 73'));
  assert.equal(document.querySelector('#modal select').selectedOptions[0].textContent,'직접 조절');
  assert.equal(calls.length,before);
  const body = document.querySelector('#modal [aria-live]').parentElement;
  body.scrollTop = 700;
  click('다시 조회');
  await wait(()=>document.body.textContent.includes('중앙값 3'));
  assert.equal(body.scrollTop,0);
  assert.deepEqual(calls.at(-1), ['exiledeck_price',1,'Test League',[0,1,2],[73,45,81]]);
  click('전체 해제');
  await wait(()=>document.body.textContent.includes('검색 조건 0개'));
  assert(adjust('생명력 최대치 +80 최소값 높이기').disabled);
  const beforeTotals = calls.length;
  click('합계만 선택');
  await wait(()=>document.body.textContent.includes('검색 조건 1개'));
  assert.equal(calls.length, beforeTotals);
  assert(!adjust('총 원소 저항 +50% 최소값 높이기').disabled);
  assert(adjust('아이템 레벨 82 최소값 높이기').disabled);
  assert(document.body.textContent.includes('≥ 45'));
  click('총 원소 저항');
  await wait(()=>document.body.textContent.includes('검색 조건 0개'));
  click('총 원소 저항');
  await wait(()=>document.body.textContent.includes('검색 조건 1개'));
  change(3,'100');
  await wait(()=>document.body.textContent.includes('≥ 50'));
  assert(adjust('총 원소 저항 +50% 최소값 높이기').disabled);
  click('다시 조회');
  await wait(()=>document.body.textContent.includes('중앙값 3'));
  assert.deepEqual(calls.at(-1), ['exiledeck_price',1,'Test League',[1],[80,50,81]]);
  const beforeReset = calls.length;
  click('처음 조건');
  await wait(()=>document.querySelector('#modal select').value === '80');
  assert(document.body.textContent.includes('≥ 64'));
  assert(document.body.textContent.includes('≥ 82'));
  assert(!adjust('생명력 최대치 +80 최소값 높이기').disabled);
  assert(adjust('총 원소 저항 +50% 최소값 높이기').disabled);
  assert.equal(calls.length,beforeReset);
  click('다시 조회');
  await wait(()=>document.body.textContent.includes('중앙값 3'));
  assert.deepEqual(calls.at(-1), ['exiledeck_price',1,'Test League',[0],[64,40,82]]);
  assert.equal(presses,1);
  click('닫기');
  await wait(()=>!side && !document.querySelector('#modal').textContent);
  const count = calls.length;
  change(1,'global');
  assert.equal(window.localStorage.getItem('poe.exiledeck.market'),'global');
  assert.equal(calls.length, count);
  fire('R5');
  await wait(()=>stale);
  assert.deepEqual(calls.at(-1), ['exiledeck_capture','global']);
  running({unAppID:id|0,bRunning:false});
  stale({serial:2,item:{}});
  await wait(()=>!events.size);
  assert(!side);
  running({unAppID:id|0,bRunning:true});
  await wait(()=>events.size);
  fire('R5');
  await wait(()=>document.querySelector('#modal').textContent.includes('글로벌 거래소'));
  fire('R5');
  await wait(()=>!side && !document.querySelector('#modal').textContent);
  change(1,'kakao');
  fire('R5');
  await wait(()=>document.querySelector('#modal').textContent.includes('카카오 거래소'));
  assert.deepEqual(calls.filter(c=>c[0]==='exiledeck_capture').at(-1), ['exiledeck_capture','kakao']);
  fire('R5');
  await wait(()=>!side && !document.querySelector('#modal').textContent);
  fire('R5');
  await wait(()=>document.querySelector('#modal').textContent.includes('poe.ninja 추정가'));
  assert.match(document.querySelector('#modal').textContent,/가격 조회 .*최대 5분/);
  assert(!document.querySelector('#modal').textContent.includes('전체 선택'));
  assert(!document.querySelector('#modal').textContent.includes('카카오 거래소'));
  fire('R5');
  await wait(()=>!side && !document.querySelector('#modal').textContent);
  fire('R5');
  await wait(()=>document.querySelector('#modal').textContent.includes('중앙값 3'));
  click('전체 선택');
  await wait(()=>document.body.textContent.includes('검색 조건 3개'));
  change(3,'90');
  await wait(()=>document.querySelector('#modal select').value === '90');
  assert(document.body.textContent.includes('≥ 1.35'));
  assert(document.body.textContent.includes('≥ 1,091.25'));
  assert(!document.body.textContent.includes('합계만 선택'));
  const minus = adjust('1초마다 생명력 1.5 재생 최소값 낮추기');
  minus.click(); minus.click();
  await wait(()=>document.body.textContent.includes('≥ 1.15'));
  click('다시 조회');
  await wait(()=>document.body.textContent.includes('중앙값 3'));
  assert.deepEqual(calls.at(-1), ['exiledeck_price',6,'Test League',[0,1,2],[1.15,1091.25,2]]);
  adjust('소켓 2개 최소값 낮추기').click();
  await wait(()=>document.body.textContent.includes('≥ 1') && !adjust('소켓 2개 최소값 높이기').disabled);
  click('처음 조건');
  await wait(()=>document.querySelector('#modal select').value === '80');
  assert(document.body.textContent.includes('≥ 1.2'));
  assert(document.body.textContent.includes('≥ 970'));
  assert(document.body.textContent.includes('≥ 2'));
  const afterCustom = calls.length;
  click('변경 취소');
  await wait(()=>document.querySelector('#modal select').value === '0');
  assert(document.body.textContent.includes('≥ 1.15'));
  assert(document.body.textContent.includes('검색 조건 3개'));
  assert.equal(calls.length,afterCustom);
  fire('R5');
  await wait(()=>!side && !document.querySelector('#modal').textContent);
  fire('R5');
  await wait(()=>document.querySelector('#modal').textContent.includes('중앙값 3'));
  change(3,'75');
  await wait(()=>document.body.textContent.includes('≥ 1.5'));
  adjust('1초마다 생명력 2.00 재생 최소값 낮추기').click();
  await wait(()=>document.body.textContent.includes('≥ 1.49'));
  click('다시 조회');
  await wait(()=>document.body.textContent.includes('중앙값 3'));
  assert.deepEqual(calls.at(-1), ['exiledeck_price',7,'Test League',[0],[1.49]]);
  const lateRunning = running;
  shuttingDown = true;
  stop();
  lateRunning({unAppID:id, bRunning:true});
  await wait(()=>!side && calls.at(-1)?.[1] === '');
  assert.equal(events.size,0);assert.equal(running,undefined);
  assert(!calls.some(c=>c[0]==='toast'));
  modal.unmount();panel.unmount();dom.window.close();
});
