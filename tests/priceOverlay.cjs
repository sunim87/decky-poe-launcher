const { strict: assert } = require('node:assert');
const { JSDOM } = require('jsdom');
const { buildSync } = require('esbuild');
const React = require('react');
const { createRoot } = require('react-dom/client');
const { test } = require('node:test');

async function mountOverlay(t, { item, quote, percent, capture, leagues, priceRPC, storage = {}, app, steam } = {}) {
  const dom = new JSDOM('<div id="panel"></div><div id="modal"></div>', {url: 'https://localhost'});
  global.window = dom.window;
  global.document = dom.window.document;
  window.localStorage.setItem('poe.pricecheck.league','Old League');
  for (const [key,value] of Object.entries(storage)) window.localStorage.setItem(key,value);
  if (percent != null) window.localStorage.setItem('poe.pricecheck.percent', percent);
  const el = React.createElement;
  let panel = createRoot(document.querySelector('#panel'));
  const modal = createRoot(document.querySelector('#modal'));
  const events = new Map();
  const calls = [];
  const id = 0x90000001;
  let running, side = false, stale, presses = 0, started = 0, shuttingDown = false;
  let clock = 1000, generation;
  const menu = {IsAnySideMenuVisible: () => side, GetQuickAccessTab: () => side ? 999 : null,
    GetOpenSideMenu: () => side ? 2 : 0, CloseSideMenus: () => { side = false; }};
  window.SteamUIStore = { MainRunningAppID: id, GetFocusedWindowInstance: () => ({MenuStore: menu}) };
  if (steam) {
    // As measured on a Steam Deck: the price window hides the menu and takes the focus
    // away, the tab stays 999, and the menu comes back some time after closing.
    Object.assign(steam, {open:0, tab:999, focus:true, closes:0, store:{
      IsAnySideMenuVisible: () => steam.open !== 0, GetQuickAccessTab: () => steam.tab,
      CloseSideMenus: () => { steam.closes++; steam.open = 0; },
    }});
    if (steam.property) Object.defineProperty(steam.store, 'm_eOpenSideMenu', {get: () => steam.open});
    else if (!steam.unknown) steam.store.GetOpenSideMenu = () => steam.open;
    window.SteamUIStore.GetFocusedWindowInstance = () => steam.focus
      ? {MenuStore: steam.other || steam.store, BrowserWindow: steam.view} : null;
    if (steam.doc) {
      // jsdom has no window focus. Keys reach this document only while it has the focus.
      // On a Steam Deck, window.focus() was ignored each time, so that is the default here.
      Object.assign(steam, {view:window, asked:0, frames:[], heard:0, turn:0, shown:0, ...steam.doc});
      window.requestAnimationFrame = fn => steam.frames.push(fn);
      window.cancelAnimationFrame = id => { steam.frames[id - 1] = undefined; };
      window.focus = () => { steam.asked++; if (steam.answers) steam.active = true; };
      document.hasFocus = () => steam.active;
      Object.defineProperty(document, 'visibilityState', {configurable:true, get: () => steam.hidden ? 'hidden' : 'visible'});
      steam.waiting = () => steam.frames.some(Boolean);
      steam.frame = () => { steam.turn++; for (let i = 0; i < steam.frames.length; i++) { const fn = steam.frames[i]; steam.frames[i] = undefined; fn?.(0); } };
      steam.key = () => {
        if (!steam.active) return;
        steam.heard++;
        document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', {key:'Escape', bubbles:true, cancelable:true}));
      };
    }
  }
  global.appStore = {GetAppOverviewByAppID: () => ({BIsRunning: () => false})};
  global.SteamClient = {GameSessions: {RegisterForAppLifetimeNotifications: cb => {
    running = cb;
    return {unregister: () => { running = undefined; if (shuttingDown) throw Error('Steam disconnected'); }};
  }}};
  const api = {
    addEventListener: (k, fn) => events.set(k, Object.assign(button => fn(button, generation), {fn})),
    removeEventListener: (k, fn) => { assert.equal(events.get(k).fn, fn); events.delete(k); },
    toaster: {toast: msg => calls.push(['toast', msg.body])},
    callable: name => name === 'price_check_quote' && priceRPC ? priceRPC : async (...args) => {
      if (name === 'price_check_bind') {
        calls.push([name, args[0]]);
        generation = args[1];
        return true;
      }
      calls.push([name, ...args]);
      if (name === 'price_check_leagues') return leagues ? leagues(args[0]) : {
        market:args[0] === 'auto' ? 'kakao' : args[0],
        choices:['Test League', 'Standard'].map(data => ({data,label:data})),
      };
      if (name === 'price_check_capture') {
        assert.equal(side, false);
        if (capture) return capture(++presses);
        if (item) return {serial: ++presses, market:'global', item};
        if (++presses === 2) return new Promise(resolve => { stale = resolve; });
        const market = args[0] === 'auto' ? 'kakao' : args[0];
        if (presses === 5) return {serial: 1, market, item: {label:'신성한 오브', baseLabel:'신성한 오브',
          rarity:'Currency', selected:[], mods:[], stack:1}};
        if (presses === 9) return {serial: 9, market, item: {label:'시험용 활',baseLabel:'대궁',rarity:'Rare',
          selected:[], mods:[
            {id:'type.quality',label:'퀄리티 20%',minimum:16,roll:20},
            {id:'equipment.crit',label:'치명타 확률 6.50%',minimum:5.2,roll:6.5,step:.01},
            {id:'type.ilvl',label:'아이템 레벨 82',minimum:82,roll:82},
            {id:'equipment.total_augment_sockets',label:'소켓 2개',minimum:2,roll:2},
            {id:'equipment.dps',label:'총 DPS 200',minimum:160,roll:200},
          ]}};
        if (presses === 8) return {serial: 8, market, item: {label:'시험용 갑옷',baseLabel:'강철 판금 갑옷',rarity:'Rare',
          selected:[], mods:[{id:'equipment.ar',label:'방어도 1,200',minimum:960,roll:1200}]}};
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
      if (name === 'price_check_quote') {
        if (!steam) assert.equal(side, true);
        if (quote) return quote(...args);
        if (presses === 9) return {matches:0,rows:[]};
        if (presses === 8 && args[3][0] === 1200) return {error:'거래소 조회 간격을 지켜 주세요.'};
        if (presses === 8 && args[3][0] === 1140) return {rows:[], matches:0};
        if (presses === 8) return {
          checkedAt: Date.now() / 1000 - 5,
          rows: [1, 1, 1, 7].map(amount => ({currency:'카오스 오브', amount})),
          groups: [{currency:'카오스 오브', count:4, low:1, median:1, distinctCount:2, distinctMedian:4}]};
        const now = Date.now() / 1000;
        if (presses === 1 && !args[2].length) return {
          checkedAt: now-3, matches: 100,
          rows: [{currency:'신성한 오브',amount:1,indexed:now-50},
                 {currency:'카오스 오브',amount:6,indexed:now-90000}],
          groups: [{currency:'신성한 오브',count:1,low:1,median:1}, {currency:'카오스 오브',count:1,low:6,median:6}],
          recent: {rows:[{currency:'신성한 오브',amount:1,indexed:now-50}],
                   groups:[{currency:'신성한 오브',count:1,low:1,median:1}]},
        };
        if (presses === 5) return args[4] ? {exchange:{amount:2,total:2,currency:'신성한 오브',checkedAt:now-41}}
          : {rows:[],matches:0,checkedAt:now};
        return {checkedAt: now-5, matches: 1234, rows: [now-360, now-9100, now-172800, undefined].map((indexed,i) => ({currency:'카오스 오브',amount:i===3?123456:3,indexed})),
          recent: {rows: [now-360, now-9100].map(indexed => ({currency:'카오스 오브',amount:3,indexed})),
            groups: [{currency:'카오스 오브',count:2,low:3,median:3}]},
          groups: [{currency: '카오스 오브', count: 4, low: 3, median: 3}]};
      }
      throw Error(name);
    },
  };
  const block = ({children}) => el('section', null, children);
  // A stand-in for the key handling inside Steam's dialog, which the plugin cannot see.
  const dialog = ({children, onCancel}) => el('section', {onKeyDown: e => { if (e.key === 'Escape') onCancel?.(); }}, children);
  const button = ({children, onClick, disabled, 'aria-label': label, onSecondaryButton, onSecondaryActionDescription}) =>
    el('button', {onClick, disabled, 'aria-label':label, title:onSecondaryActionDescription,
      onKeyDown: e => { if (e.key==='x') onSecondaryButton?.(e); }}, children);
  const ui = {
    Focusable: React.forwardRef((props, ref) => el('div', {...props, ref})),
    Navigation: {OpenQuickAccessMenu: tab => { assert.equal(tab, 999); if (!steam) side = true;
      else if (!steam.late) Object.assign(steam, {open:2, tab:999, openedIn:steam.turn}); }, CloseSideMenus: () => {side = false;}},
    PanelSection: block, PanelSectionRow: block, ModalRoot: steam?.doc ? dialog : block, DialogButton: button, ButtonItem: button,
    ToggleField: ({checked, label, onChange, disabled}) => el('button', {disabled, onClick: () => onChange(!checked)}, label),
    DropdownItem: ({label, rgOptions, selectedOption, onChange}) => el('select', {'aria-label':label, value:selectedOption,
      onChange: e => onChange({data:e.target.value})}, ...rgOptions.map(o => el('option', {value:o.data}, o.label))),
    showModal(element, parent, opts) {
      assert.equal(parent, undefined);
      assert.equal(opts.bNeverPopOut, true);
      if (steam) {
        if (steam.fails) throw Error('Steam cannot open a window');
        let finish, open = true;
        steam.shown++;
        // Supposition, not a measurement: the focus returns only if the tab opened in an earlier frame.
        if (steam.race) {
          steam.active = false;
          if (steam.openedIn !== steam.turn) setTimeout(() => { steam.active = true; }, 3);
        }
        const ClosedPromise = new Promise(resolve => { finish = resolve; });
        steam.open = 0;
        steam.focus = false;
        const Close = () => {
          if (!open) return;
          open = false;
          modal.render(null);
          finish();
          const restore = () => { steam.focus = true; steam.open = 2; };
          if (steam.delay === 0) restore();
          else if (steam.delay) setTimeout(restore, steam.delay);
        };
        steam.escape = () => { Close(); opts.fnOnClose(); };
        steam.own = element.props.closeModal;
        steam.opened?.();
        modal.render(el(React.StrictMode, null, steam.doc ? element : React.cloneElement(element, {closeModal:steam.escape})));
        return {Close, ClosedPromise};
      }
      const Close = () => { modal.render(null); if (shuttingDown) throw Error('Modal disposed'); opts.fnOnClose(); };
      modal.render(el(React.StrictMode, null, React.cloneElement(element, {closeModal:Close})));
      return {Close};
    },
  };
  const code = buildSync({entryPoints:['src/priceCheck.tsx'], bundle:true, write:false, platform:'node',
    format:'cjs', jsx:'automatic', packages:'external'}).outputFiles[0].text;
  const mod = {exports:{}};
  new Function('module','require','performance',code)(mod,
    name => name === '@decky/ui' ? ui : name === '@decky/api' ? api : require(name), {now:()=>clock});
  const wait = async fn => {
    for(let i=0;i<70;i++) { await new Promise(r=>setTimeout(r,8)); if(fn())return; }
    assert.fail(document.body.textContent + JSON.stringify(calls));
  };
  const click = text => [...document.querySelectorAll('button')].find(b=>b.textContent.includes(text)).click();
  const change = (label,value) => {
    const select = document.querySelector('select[aria-label="' + label + '"]');
    assert(select, label);
    select.value=value;
    select.dispatchEvent(new window.Event('change',{bubbles:true})); };
  const fire = k => {clock+=400; events.get('price_check_button')(k);};
  const stop = mod.exports.startOverlay(async () => {started++;if(app)return app();return id;});
  panel.render(el(mod.exports.PriceSettings));
  t.after(() => {
    if (!shuttingDown) stop();
    modal.unmount();
    panel.unmount();
    dom.window.close();
  });
  await wait(()=>document.querySelector('button'));
  return {
    exports: mod.exports, calls, events, id, fire, stop, wait, click, change,
    reopen() {
      panel.unmount();
      panel=createRoot(document.querySelector('#panel'));
      panel.render(el(mod.exports.PriceSettings));
    },
    get running() { return running; }, get started() { return started; },
    get side() { return side; }, set side(value) { side = value; },
    advance(ms) { clock += ms; },
    get stale() { return stale; }, get presses() { return presses; },
    set shuttingDown(value) { shuttingDown = value; },
  };
}

test('previous beta preferences still work and new settings take precedence',async t=>{
  const h=await mountOverlay(t,{storage:{
    'poe.exiledeck.enabled':'1', 'poe.exiledeck.key':'R5', 'poe.exiledeck.market':'global',
    'poe.exiledeck.league':'Standard', 'poe.pricecheck.market':'kakao'
  }});
  const select=label=>document.querySelector('select[aria-label="'+label+'"]');
  await h.wait(()=>h.events.size && select('단축키'));
  assert.equal(select('단축키').value,'R5');
  assert.equal(select('거래소').value,'kakao');
  h.change('단축키','L5');
  await h.wait(()=>window.localStorage.getItem('poe.pricecheck.key')==='L5');
  assert.equal(window.localStorage.getItem('poe.exiledeck.key'),'R5');
});

test('invalid dropdown events cannot clear the hotkey, market or current league',async t=>{
  const h=await mountOverlay(t);
  h.click('한글 시세 조회');
  await h.wait(()=>h.events.size && document.querySelector('select'));
  const before=h.calls.length;
  for (const label of ['단축키','거래소','거래 리그']) h.change(label,'missing');
  assert.equal(h.calls.length,before);
  assert.equal(window.localStorage.getItem('poe.pricecheck.key'),null);
  assert.equal(window.localStorage.getItem('poe.pricecheck.market'),null);
  assert.equal(window.localStorage.getItem('poe.pricecheck.league'),'Old League');
});

test('a detached Steam menu during resume skips copy and the next press still works',async t=>{
  const h=await mountOverlay(t);
  h.click('한글 시세 조회');
  await h.wait(()=>h.events.size);
  const saved=window.SteamUIStore.GetFocusedWindowInstance;
  window.SteamUIStore.GetFocusedWindowInstance=()=>{throw Error('detached')};
  h.fire('L5');
  assert.equal(h.presses,0);
  window.SteamUIStore.GetFocusedWindowInstance=saved;
  h.events.get('price_check_button')('L5');
  await h.wait(()=>h.presses===1);
});

test('Decky settings, capture, price, re-query, closing and stale callbacks', async t => {
  const h = await mountOverlay(t);
  const { calls, events, id, fire, stop, wait, click, change } = h;
  assert.equal(h.started,0); assert.equal(events.size,0);
  click('한글 시세 조회');
  await wait(()=>events.size && document.querySelector('select'));
  assert.equal(document.querySelector('select').value,'L5');
  const market = document.querySelectorAll('select')[1];
  assert.equal(market.value, 'auto');
  assert.deepEqual([...market.options].map(o => o.textContent), ['자동 선택','카카오','글로벌']);
  assert.deepEqual(calls[0], ['price_check_bind','L5']);
  click('리그 목록');
  await wait(()=>document.body.textContent.includes('Test League'));
  const leagueChoice = document.querySelectorAll('select')[2];
  assert.equal(leagueChoice.value,'Old League');
  assert(leagueChoice.selectedOptions[0].textContent.includes('목록에 없음'));
  assert.equal(window.localStorage.getItem('poe.pricecheck.league'),'Old League');
  change('거래 리그','Test League'); change('단축키','R5');
  await wait(()=>calls.at(-1)[1] === 'R5');
  assert(!leagueChoice.textContent.includes('Old League'));
  assert.equal(window.localStorage.getItem('poe.pricecheck.key'),'R5');
  h.side = true; fire('R5'); h.side = false;
  events.get('price_check_button')('L5');
  assert.equal(h.presses,0);
  events.get('price_check_button')('R5');
  await wait(()=>document.querySelector('#modal').textContent.includes('중앙값 3'));
  assert(document.querySelector('#modal').textContent.includes('카카오 거래소'));
  assert.match(document.querySelector('#modal').textContent,/가격 조회 .*최대 3분/);
  assert(document.body.textContent.includes('검색 1,234건 중 낮은 호가 4건 기준'));
  assert(document.body.textContent.includes('123,456 카오스 오브'));
  assert.deepEqual(calls.at(-2), ['price_check_capture','auto']);
  assert.equal(calls.filter(c => c[0] === 'price_check_quote').length, 1);
  assert.deepEqual(calls.at(-1), ['price_check_quote',1,'Test League',[0],[64,40,82]]);
  const beforeRepeat = calls.length;
  const appChecks = h.started;
  change('단축키', 'R5');
  change('거래소', 'auto');
  change('거래 리그', 'Test League');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.started, appChecks, 'selecting current settings should not rebind the hotkey');
  assert(h.side, 'selecting current settings should not dismiss the quote');
  h.running({unAppID:id|0,bRunning:true});
  h.running({unAppID:0,bRunning:true});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.slice(beforeRepeat), [],'duplicate Steam start reset the active item');
  for (const age of ['6분 전','2시간 전','2일 전','시간 미상']) assert(document.querySelector('#modal').textContent.includes(age));
  click('24시간 이내');
  await wait(()=>document.body.textContent.includes('카오스 오브 2건'));
  assert(!document.body.textContent.includes('123,456 카오스 오브'));
  assert(!document.body.textContent.includes('2일 전'));
  click('24시간 이내');
  await wait(()=>document.body.textContent.includes('카오스 오브 4건'));
  assert.equal(calls.length,beforeRepeat);
  click('24시간 이내');
  await wait(()=>document.body.textContent.includes('낮은 호가 4건 중 최근 2건'));
  click('생명력');
  await wait(()=>document.body.textContent.includes('조건이 변경'));
  assert(!document.body.textContent.includes('중앙값 3'));
  assert(!document.body.textContent.includes('가격 조회'));
  const beforeUndo = calls.length;
  click('변경 취소');
  await wait(()=>document.body.textContent.includes('중앙값 3'));
  assert.equal(calls.length,beforeUndo);
  assert(document.body.textContent.includes('낮은 호가 4건 중 최근 2건'), 'undo lost the 24-hour filter');
  click('생명력');
  await wait(()=>document.body.textContent.includes('조건이 변경'));
  click('다시 조회');
  await wait(()=>document.body.textContent.includes('신성한 오브 1건'));
  assert.deepEqual(calls.at(-1), ['price_check_quote',1,'Test League',[],[64,40,82]]);
  assert(document.body.textContent.includes('낮은 호가 2건 중 최근 1건'), 're-query lost the 24-hour filter');
  const before = calls.length;
  assert(document.body.textContent.includes('직전 조건과 비교'));
  click('직전 조건과 비교');
  const comparison = () => [...document.querySelectorAll('#modal table tbody tr:has(td)')].map(
    tr => [...tr.cells].map(cell => cell.textContent));
  await wait(()=>comparison().length === 3);
  assert.deepEqual(comparison(), [
    ['카오스 오브', '3 · 2건', '—'],
    ['신성한 오브', '—', '1 · 1건'],
    ['생명력 최대치 +80', '≥ 64', '해제'],
  ]);
  click('24시간 이내');
  await wait(()=>comparison()[0][2] === '6 · 1건');
  assert.equal(comparison()[0][1], '3 · 4건');
  click('비교 닫기');
  await wait(()=>!comparison().length);
  assert.equal(calls.length, before);
  click('전체 선택');
  await wait(()=>document.body.textContent.includes('검색 조건 3개'));
  const adjust = label => document.querySelector('button[aria-label="' + label + '"]');
  adjust('아이템 레벨 82 최소값 낮추기').click();
  await wait(()=>document.body.textContent.includes('≥ 81'));
  change('옵션·장비 수치 최소 기준','90');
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
  assert.deepEqual(calls.at(-1), ['price_check_quote',1,'Test League',[0,1,2],[73,45,81]]);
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
  change('옵션·장비 수치 최소 기준','100');
  await wait(()=>document.body.textContent.includes('≥ 50'));
  assert(adjust('총 원소 저항 +50% 최소값 높이기').disabled);
  click('다시 조회');
  await wait(()=>document.body.textContent.includes('중앙값 3'));
  assert.deepEqual(calls.at(-1), ['price_check_quote',1,'Test League',[1],[80,50,81]]);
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
  assert.deepEqual(calls.at(-1), ['price_check_quote',1,'Test League',[0],[64,40,82]]);
  assert.equal(h.presses,1);
  click('닫기');
  await wait(()=>!h.side && !document.querySelector('#modal').textContent);
  const count = calls.length;
  change('거래소','global');
  assert.equal(window.localStorage.getItem('poe.pricecheck.market'),'global');
  assert.deepEqual(calls.slice(count), [['price_check_leagues','global']]);
  fire('R5');
  await wait(()=>h.stale);
  assert.deepEqual(calls.at(-1), ['price_check_capture','global']);
  h.running({unAppID:id|0,bRunning:false});
  h.stale({serial:2,item:{}});
  await wait(()=>!events.size);
  assert(!h.side);
  h.running({unAppID:id|0,bRunning:true});
  await wait(()=>events.size);
  fire('R5');
  await wait(()=>document.querySelector('#modal').textContent.includes('글로벌 거래소'));
  await wait(()=>document.body.textContent.includes('카오스 오브 4건'));
  assert(document.body.textContent.includes('2일 전'), 'a new item should start with all listings');
  fire('R5');
  await wait(()=>!h.side && !document.querySelector('#modal').textContent);
  change('거래소','kakao');
  fire('R5');
  await wait(()=>document.querySelector('#modal').textContent.includes('카카오 거래소'));
  assert.deepEqual(calls.filter(c=>c[0]==='price_check_capture').at(-1), ['price_check_capture','kakao']);
  fire('R5');
  await wait(()=>!h.side && !document.querySelector('#modal').textContent);
  fire('R5');
  await wait(()=>document.querySelector('#modal').textContent.includes('공식 매물을 찾지 못했습니다'));
  assert(document.querySelector('#modal').textContent.includes('카카오 거래소'));
  click('poe.ninja 환산');
  await wait(()=>document.querySelector('#modal').textContent.includes('poe.ninja 추정가'));
  assert.match(document.querySelector('#modal').textContent,/가격 조회 .*최대 5분/);
  assert(!document.querySelector('#modal').textContent.includes('전체 선택'));
  assert(!document.querySelector('#modal').textContent.includes('카카오 거래소'));
  fire('R5');
  await wait(()=>!h.side && !document.querySelector('#modal').textContent);
  fire('R5');
  await wait(()=>document.querySelector('#modal').textContent.includes('중앙값 3'));
  click('전체 선택');
  await wait(()=>document.body.textContent.includes('검색 조건 3개'));
  change('옵션·장비 수치 최소 기준','90');
  await wait(()=>document.querySelector('#modal select').value === '90');
  assert(document.body.textContent.includes('≥ 1.35'));
  assert(document.body.textContent.includes('≥ 1,091.25'));
  assert(!document.body.textContent.includes('합계만 선택'));
  const minus = adjust('1초마다 생명력 1.5 재생 최소값 낮추기');
  minus.click(); minus.click();
  await wait(()=>document.body.textContent.includes('≥ 1.15'));
  click('다시 조회');
  await wait(()=>document.body.textContent.includes('중앙값 3'));
  assert.deepEqual(calls.at(-1), ['price_check_quote',6,'Test League',[0,1,2],[1.15,1091.25,2]]);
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
  await wait(()=>!h.side && !document.querySelector('#modal').textContent);
  fire('R5');
  await wait(()=>document.querySelector('#modal').textContent.includes('중앙값 3'));
  change('옵션·장비 수치 최소 기준','75');
  await wait(()=>document.body.textContent.includes('≥ 1.5'));
  adjust('1초마다 생명력 2.00 재생 최소값 낮추기').click();
  await wait(()=>document.body.textContent.includes('≥ 1.49'));
  click('다시 조회');
  await wait(()=>document.body.textContent.includes('중앙값 3'));
  assert.deepEqual(calls.at(-1), ['price_check_quote',7,'Test League',[0],[1.49]]);
  assert(!document.body.textContent.includes('같은 판매자'));
  assert(!document.body.textContent.includes('비교할 매물이 적습니다'));
  fire('R5');
  await wait(()=>!h.side && !document.querySelector('#modal').textContent);
  fire('R5');
  await wait(()=>document.body.textContent.includes('같은 판매자·같은 가격을 묶으면 2건 · 중앙값 4'));
  assert(document.body.textContent.includes('최저 1　중앙값 1'));
  assert(document.body.textContent.includes('비교할 매물이 적습니다'));
  assert.deepEqual(calls.at(-1), ['price_check_quote',8,'Test League',[],[960]]);
  const beforeDefence = calls.length;
  change('옵션·장비 수치 최소 기준', '95');
  await wait(()=>document.body.textContent.includes('≥ 1,140'));
  assert(document.body.textContent.includes('중앙값 4'));
  click('변경 취소');
  await wait(()=>document.querySelector('#modal select').value === '80');
  assert(document.body.textContent.includes('≥ 960'));
  assert(!document.body.textContent.includes('변경 취소'));
  assert.equal(calls.length,beforeDefence);
  click('방어도 1,200');
  await wait(()=>document.body.textContent.includes('검색 조건 1개'));
  change('옵션·장비 수치 최소 기준','90');
  await wait(()=>document.body.textContent.includes('≥ 1,080'));
  assert.equal(calls.length,beforeDefence);
  click('다시 조회');
  await wait(()=>document.body.textContent.includes('중앙값 4'));
  assert.deepEqual(calls.at(-1), ['price_check_quote',8,'Test League',[0],[1080]]);
  for (const [percent, message] of [['100','조회 간격'], ['95','가격이 표시된 매물이 없습니다']]) {
    change('옵션·장비 수치 최소 기준',percent);
    await wait(()=>document.body.textContent.includes('조건이 변경'));
    click('다시 조회');
    await wait(()=>document.body.textContent.includes(message));
    assert(!document.body.textContent.includes('중앙값 4'));
    const afterFailure = calls.length;
    if (percent === '95') {
      assert(document.body.textContent.includes('옵션 기준 낮추기'));
      click('옵션 기준 낮추기');
      await wait(()=>document.body.textContent.includes('조건이 변경'));
      assert(document.body.textContent.includes('≥ 1,080'));
      assert.equal(document.querySelector('#modal select').value, '90');
      click('변경 취소');
      await wait(()=>document.body.textContent.includes('≥ 1,140'));
      assert.equal(calls.length, afterFailure);
    } else {
      assert(!document.body.textContent.includes('옵션 기준 낮추기'));
    }
    click('이전 결과');
    await wait(()=>document.body.textContent.includes('이전 결과 · 가격 조회'));
    assert(document.body.textContent.includes('중앙값 4'));
    assert.equal(document.querySelector('#modal select').value,'90');
    assert(document.body.textContent.includes('≥ 1,080'));
    assert.equal(calls.length,afterFailure);
  }
  const originalNow = Date.now;
  try {
    Date.now = () => originalNow() + 181000;
    change('옵션·장비 수치 최소 기준','100');
    await wait(()=>document.body.textContent.includes('조건이 변경'));
    click('다시 조회');
    await wait(()=>document.body.textContent.includes('조회 간격'));
    assert(!document.body.textContent.includes('이전 결과'));
  } finally {
    Date.now = originalNow;
  }
  fire('R5');
  await wait(()=>!h.side && !document.querySelector('#modal').textContent);
  fire('R5');
  await wait(()=>document.body.textContent.includes('가격이 표시된 매물이 없습니다'));
  assert(!document.body.textContent.includes('옵션 기준 낮추기'));
  click('전체 선택');
  await wait(()=>document.body.textContent.includes('검색 조건 5개'));
  click('총 DPS 200');
  await wait(()=>document.body.textContent.includes('검색 조건 4개'));
  click('다시 조회');
  await wait(()=>document.body.textContent.includes('옵션 기준 낮추기'));
  const beforeRelax = calls.length;
  click('옵션 기준 낮추기');
  await wait(()=>document.body.textContent.includes('≥ 4.88'));
  assert.equal(calls.length, beforeRelax);
  assert.equal(document.querySelector('#modal select').value,'0');
  click('다시 조회');
  await wait(()=>document.body.textContent.includes('옵션 기준 낮추기'));
  assert.deepEqual(calls.at(-1), ['price_check_quote',9,'Test League',[0,1,2,3],[15,4.88,82,2,160]]);
  change('옵션·장비 수치 최소 기준','50');
  await wait(()=>document.body.textContent.includes('조건이 변경'));
  click('다시 조회');
  await wait(()=>document.body.textContent.includes('가격이 표시된 매물이 없습니다'));
  assert(!document.body.textContent.includes('옵션 기준 낮추기'));
  const lateRunning = h.running;
  h.shuttingDown = true;
  stop();
  lateRunning({unAppID:id, bRunning:true});
  await wait(()=>!h.side && calls.at(-1)?.[1] === '');
  assert.equal(events.size,0);assert.equal(h.running,undefined);
  assert(!calls.some(c=>c[0]==='toast'));
});

const weapon = {
  label:'시험용 활', baseLabel:'대궁', rarity:'Rare', selected:[0,1], mods:[
    {id:'explicit.stat_3299347043',label:'생명력 최대치 +80',minimum:64,roll:80},
    {id:'explicit.stat_3325883026',label:'1초마다 생명력 2.00 재생',minimum:1.6,roll:2,step:.01},
    {id:'equipment.aps',label:'초당 공격 횟수 1.54',minimum:1.23,roll:1.54,step:.01},
    {id:'equipment.total_augment_sockets',label:'소켓 2개',minimum:2,roll:2},
    {id:'type.ilvl',label:'아이템 레벨 82',minimum:82,roll:82},
  ],
};
async function openWeapon(t, options = {}) {
  const h = await mountOverlay(t, {item:weapon, quote:()=>({matches:0,rows:[]}), ...options});
  h.click('한글 시세 조회');
  await h.wait(()=>h.events.size && document.querySelector('select'));
  h.fire('L5');
  await h.wait(()=>document.querySelector('#modal select') && !document.body.textContent.includes('시세를 조회하고 있습니다') && h.calls.at(-1)[0] === 'price_check_quote');
  return h;
}

test('item level is opt-in, shows the suggested floor and supports a manual return to the real level', async t => {
  const item = {...weapon, selected:[], mods:[weapon.mods[0], {id:'type.ilvl',label:'아이템 레벨 84',minimum:82,roll:84}]};
  const {calls, click, change, wait} = await openWeapon(t, {item,percent:100});
  const has = label => document.querySelector('#modal').textContent.includes(label);
  const plus = () => document.querySelector('button[aria-label="아이템 레벨 84 최소값 높이기"]');
  assert(has('아이템 레벨 84 · 권장 최소 82') && has('검색 ≥ 82'));
  assert(plus().disabled);
  assert.deepEqual(calls.at(-1).slice(3), [[],[80,82]]);
  click('아이템 레벨 84');
  await wait(()=>!plus().disabled);
  click('다시 조회');
  await wait(()=>has('옵션을 줄여'));
  assert.deepEqual(calls.at(-1).slice(3), [[1],[80,82]]);
  plus().click();
  await wait(()=>has('검색 ≥ 83'));
  change('옵션·장비 수치 최소 기준', '50');
  await wait(()=>has('≥ 40'));
  assert(has('검색 ≥ 83'));
  plus().click();
  await wait(()=>has('검색 ≥ 84') && plus().disabled);
  click('다시 조회');
  await wait(()=>has('옵션을 줄여'));
  assert.deepEqual(calls.at(-1).slice(3), [[1],[40,84]]);
  click('처음 조건');
  await wait(()=>has('검색 ≥ 82') && plus().disabled);
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,3);
});

test('an unreadable install state still releases the controller when a game stops', async t => {
  let fail = true;
  const h = await mountOverlay(t, {app:async()=>{if(fail)throw Error('not signed in');return 0x90000001;}});
  h.click('한글 시세 조회');
  await h.wait(()=>h.events.size);
  assert(h.running);
  h.running({unAppID:0,bRunning:false});
  assert.equal(h.events.size,0);
  h.running({unAppID:123,bRunning:true});
  assert.equal(h.events.size,1);
  fail = false;
  h.exports.refreshOverlay();
  await h.wait(()=>h.started===2 && h.events.size);
  h.running({unAppID:123,bRunning:false});
  assert.equal(h.events.size,1);
});

test('the current season is used until a league has been chosen', async t => {
  const open = async (leagues, storage) => {
    const h = await mountOverlay(t, {item:weapon, quote:()=>({matches:0,rows:[]}), leagues, storage});
    h.click('한글 시세 조회');
    await h.wait(()=>h.events.size);
    h.fire('L5');
    await h.wait(()=>h.calls.at(-1)[0] === 'price_check_quote');
    return h;
  };
  const list = async market => ({market, choices:['HC New','New','Standard'].map(data=>({data,label:data}))});
  let h = await open(list, {'poe.pricecheck.league':''});
  assert.equal(h.calls.at(-1)[2], 'New');
  assert(h.calls.some(c=>c[0]==='toast' && c[1].includes('New')));
  assert.equal(window.localStorage.getItem('poe.pricecheck.league'), 'New');
  assert.equal(document.querySelector('select[aria-label="거래 리그"]').value, 'New');
  h = await open(list, {'poe.pricecheck.league':'Standard'});
  assert.equal(h.calls.at(-1)[2], 'Standard');
  assert(!h.calls.some(c=>c[0]==='price_check_leagues'));
});

test('an unconfirmed league stops the first lookup and says when to retry', async t => {
  let reply;
  const choices = (...ids) => ({market:'global', choices:ids.map(data=>({data,label:data}))});
  const start = async storage => {
    const h = await mountOverlay(t, {item:weapon, quote:()=>({matches:0,rows:[]}), leagues:()=>reply(),
      storage:{'poe.pricecheck.league':'', ...storage}});
    h.click('한글 시세 조회');
    await h.wait(()=>h.events.size && document.querySelector('select'));
    return {...h, count:name=>h.calls.filter(c=>c[0]==='price_check_' + name).length,
      toasts:()=>h.calls.filter(c=>c[0]==='toast').map(c=>c[1]),
      league:()=>document.querySelector('select[aria-label="거래 리그"]')};
  };
  const limited = () => ({error:'거래소 조회 한도에 도달했습니다.',retryAfter:61});
  for (const [failure, text] of [[limited, /조회 한도에 도달.*조회하지 않았습니다\. .*\d+시 \d+분 \d+초 이후 아이템을 다시 선택/],
    [()=>({error:'offline'}), /^offline .*조회하지 않았습니다\. 아이템을 다시 선택/],
    [()=>{ throw Error('disconnected'); }, /조회하지 않았습니다/], [()=>choices(), /조회하지 않았습니다/],
    [()=>({...choices('New'),market:'kakao'}), /조회하지 않았습니다/]]) {
    reply = failure;
    const h = await start();
    h.fire('L5');
    await h.wait(()=>h.toasts().length);
    await new Promise(resolve=>setTimeout(resolve,30));
    assert.match(h.toasts()[0], text);
    assert.equal(h.toasts().length, 1);
    // One press is one list request, and nothing repeats it in the background.
    assert.deepEqual([h.count('leagues'), h.count('quote')], [1, 0]);
    assert(!document.querySelector('#modal').textContent);
    assert.equal(window.localStorage.getItem('poe.pricecheck.league'), '');
    assert.equal(h.league().value, '');
    // The next press works as soon as the list does.
    reply = () => choices('New','Standard');
    h.fire('L5');
    await h.wait(()=>h.count('quote') === 1);
    assert.equal(h.calls.at(-1)[2], 'New');
    await h.wait(()=>h.league().value === 'New');
    assert(!h.league().textContent.includes('자동 선택'));
  }

  // Standard picked by hand needs no list, even during the wait.
  reply = limited;
  let h = await start();
  h.fire('L5');
  await h.wait(()=>h.toasts().length);
  h.change('거래 리그','Standard');
  await h.wait(()=>h.league().value === 'Standard');
  h.fire('L5');
  await h.wait(()=>h.count('quote') === 1);
  assert.equal(h.calls.at(-1)[2], 'Standard');
  assert.equal(h.count('leagues'), 1);

  // A valid list without a season leaves only Standard, which is announced and not saved.
  reply = () => choices('Standard','Hardcore');
  h = await start();
  h.fire('L5');
  await h.wait(()=>h.count('quote') === 1);
  assert.equal(h.calls.at(-1)[2], 'Standard');
  assert.match(h.toasts()[0], /현재 시즌이 없어/);
  assert.equal(window.localStorage.getItem('poe.pricecheck.league'), '');
});

test('a cancelled first lookup cannot save a late automatic season', async t => {
  let finish;
  const h = await mountOverlay(t, {item:weapon, storage:{'poe.pricecheck.league':''},
    leagues:market=>new Promise(resolve=>{ finish=()=>resolve({market,choices:[{data:'Old',label:'Old'}]}); })});
  h.click('한글 시세 조회');
  await h.wait(()=>h.events.size);
  h.fire('L5');
  await h.wait(()=>finish);
  h.click('한글 시세 조회');
  await h.wait(()=>!h.events.size);
  finish();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(window.localStorage.getItem('poe.pricecheck.league'), '');
  assert(!h.calls.some(c=>c[0]==='price_check_quote'));
});

test('an ended season is replaced only when it was picked automatically', async t => {
  for (const [auto, wait] of [['1', 0], ['0', 0], ['1', 61], ['0', 61]]) {
    const h = await mountOverlay(t, {item:weapon, quote:(_serial, league)=>league === 'Old'
      ? {error:'선택한 거래소에 없는 리그입니다.',leagueMissing:true,...(wait && {retryAfter:wait})} : {matches:0,rows:[]},
      leagues:async market => ({market, choices:['New','Standard'].map(data=>({data,label:data}))}),
      storage:{'poe.pricecheck.league':'Old','poe.pricecheck.leagueAuto':auto}});
    h.click('한글 시세 조회');
    await h.wait(()=>h.events.size);
    h.fire('L5');
    const quotes = () => h.calls.filter(c=>c[0]==='price_check_quote');
    await h.wait(()=>document.querySelector('#modal').textContent.includes(auto === '1' ? '이전 시즌이' : '없는 리그입니다'));
    // The refused league stays in this window, so a wait must not suggest repeating the search.
    if (wait) assert.match(document.querySelector('#modal').textContent, /요청 당시 대기 .* 이후 창을 닫고 아이템을 다시 선택하세요/);
    h.click('닫기');
    await h.wait(()=>!document.querySelector('#modal').textContent);
    h.fire('L5');
    await h.wait(()=>quotes().length === 2);
    assert.equal(quotes()[1][2], auto === '1' ? 'New' : 'Old');
  }
});

test('selecting everything stops at the trade site limit', async t => {
  const {calls, click, wait} = await openWeapon(t, {item:{...weapon,selected:[],most:[0]}});
  assert(!document.querySelector('#modal').textContent.includes('전체 선택'));
  click('최대 1개 선택');
  await wait(()=>document.querySelector('#modal').textContent.includes('조건이 변경됐습니다'));
  click('다시 조회');
  await wait(()=>calls.filter(c=>c[0]==='price_check_quote').length === 2);
  assert.deepEqual(calls.at(-1)[3], [0]);
});

test('an option without a number has no threshold controls', async t => {
  const flag={id:'enchant.stat_2954116742|8810',label:'할당 멀티태스킹 (향상)',minimum:1,roll:1,flag:true};
  const {calls, click, change, wait} = await openWeapon(t, {item:{...weapon,mods:[...weapon.mods,flag]}});
  const has = label => document.querySelector(`button[aria-label="${label}"]`);
  assert(has(weapon.mods[0].label + ' 최소값 낮추기') && !has(flag.label + ' 최소값 낮추기'));
  change('옵션·장비 수치 최소 기준', '50');
  click(flag.label);
  await wait(()=>document.querySelector('#modal').textContent.includes('검색 조건 3개'));
  click('다시 조회');
  await wait(()=>calls.filter(c=>c[0]==='price_check_quote').length === 2);
  assert(calls.at(-1)[3].includes(weapon.mods.length));
  assert.equal(calls.at(-1)[4].at(-1), 1);
});

test('options left out of the search are named next to the filters', async t => {
  await openWeapon(t, {item:{...weapon,unread:['새 옵션 12% 증가','다른 옵션 3 (룬)']}});
  assert.match(document.querySelector('#modal').textContent, /검색에 넣지 못한 옵션 2개 · 새 옵션 12% 증가 \/ 다른 옵션 3 \(룬\)/);
});

test('advanced copy opts in for the next press only when enabled in settings',async t=>{
  const h=await mountOverlay(t,{item:weapon,quote:()=>sampleQuote(2)});
  const captures=()=>h.calls.filter(c=>c[0]==='price_check_capture');
  h.click('한글 시세 조회');
  await h.wait(()=>h.events.size && document.body.textContent.includes('조회 세부 설정'));
  h.click('조회 세부 설정');
  await h.wait(()=>document.body.textContent.includes('상세 옵션 복사'));
  h.click('상세 옵션 복사');
  await h.wait(()=>window.localStorage.getItem('poe.pricecheck.advanced')==='1');
  assert.equal(captures().length,0);
  h.fire('L5');
  await h.wait(()=>document.querySelector('#modal').textContent.includes('중앙값 2'));
  assert.deepEqual(captures(),[['price_check_capture','auto',true]]);
  h.click('닫기');
  await h.wait(()=>!document.querySelector('#modal').textContent);
  h.click('상세 옵션 복사');
  await h.wait(()=>window.localStorage.getItem('poe.pricecheck.advanced')==='0');
  h.fire('L5');
  await h.wait(()=>captures().length===2);
  assert.deepEqual(captures()[1],['price_check_capture','auto']);
});

for (const count of [1,3]) test('unidentified unique candidate lookup, count '+count,async t=>{
  const item={label:'황금 반지',baseLabel:'황금 반지',rarity:'Unique',selected:[],mods:[],
    uniqueChoices:['벤토의 도박','앤드바리우스','페란두스 봉인'].slice(0,count).map(label=>({label}))};
  const h=await mountOverlay(t,{item,quote:(_id,_l,_s,_v,_e,_b,opts)=>sampleQuote(5+opts.uniqueIndex)});
  const prices=()=>h.calls.filter(c=>c[0]==='price_check_quote');
  const has=s=>document.querySelector('#modal').textContent.includes(s);
  h.click('한글 시세 조회');
  await h.wait(()=>h.events.size);
  h.fire('L5');
  if (count>1) {
    await h.wait(()=>has('앤드바리우스'));
    assert.equal(prices().length,0);
    h.click('앤드바리우스');
    await h.wait(()=>has('중앙값 6'));
    assert.equal(prices()[0].at(-1).uniqueIndex,1);
    h.click('다른 후보 선택');
    await h.wait(()=>has('벤토의 도박') && !has('중앙값 6'));
    h.click('벤토의 도박');
  }
  await h.wait(()=>has('중앙값 5'));
  assert(has('감정된 후보') && !has('직전 조건과 비교'));
  assert.equal(prices().at(-1).at(-1).uniqueIndex,0);
  assert.equal(prices().length,count===1?1:2);
});

test('unique rolls show a separate range without changing the filter value',async t=>{
  const item={...weapon,rarity:'Unique',mods:[{id:'explicit.stat_1',label:'힘 +56',range:'50–70',roll:56,minimum:44}],selected:[0]};
  const {calls}=await openWeapon(t,{item});
  assert(document.querySelector('#modal').textContent.includes('힘 +56 (범위 50–70)'));
  assert.deepEqual(calls.at(-1)[4],[44]);
  assert.equal(item.mods[0].label,'힘 +56');
});

test('a synchronous Decky RPC error can be retried without exposing its contents',async t=>{
  let tries=0;
  const h=await mountOverlay(t,{item:weapon,priceRPC:()=>{
    if (++tries===1) throw Error('private diagnostic');
    return Promise.resolve(sampleQuote(5));
  }});
  h.click('한글 시세 조회');
  await h.wait(()=>h.events.size);
  h.fire('L5');
  await h.wait(()=>document.body.textContent.includes('시세 조회 서비스와 연결이 끊어졌습니다'));
  assert(!document.body.textContent.includes('private diagnostic'));
  h.click('다시 조회');
  await h.wait(()=>document.body.textContent.includes('중앙값 5'));
  assert.equal(tries,2);
});

test('listing totals stay on the first page and never carry over to the next listing',async t=>{
  const id='pseudo.pseudo_total_elemental_resistance';
  const item={...weapon,selected:[5],mods:[...weapon.mods,{id,label:'총 원소 저항 +35%',minimum:28,roll:35}]};
  const details=Object.fromEntries(weapon.mods.map(m=>[m.id,m.label]));
  const rows=[{amount:1,currency:'카오스 오브',details:{...details,[id]:'총 원소 저항 +42% (확인분)'}},
              {amount:2,currency:'카오스 오브',details}];
  const {click,wait,calls}=await openWeapon(t,{item,quote:()=>({rows,checkedAt:Date.now()/1000})});
  click('매물 상세 비교');
  await wait(()=>document.querySelector('#modal td'));
  const table=()=>document.querySelector('#modal table').textContent;
  assert(table().includes('총 원소 저항 +35%총 원소 저항 +42% (확인분)'));
  click('다음 매물');
  await wait(()=>document.body.textContent.includes('선택한 조건 중 1개'));
  assert(!table().includes('확인분'));
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,1);
});

test('gold cap is opt-in, survives history and does not spend a query on selection',async t=>{
  const {click,wait,calls,change}=await openWeapon(t,{quote:()=>sampleQuote(3)});
  const prices=()=>calls.filter(c=>c[0]==='price_check_quote');
  const text=()=>document.querySelector('#modal').textContent;
  const fee=()=>document.querySelector('select[aria-label="골드 수수료"]');
  click('거래소 검색 조건');
  await wait(fee);
  assert.equal(fee().value,'0');
  change('골드 수수료','5000');
  await wait(()=>text().includes('수수료 1~5,000 골드') && text().includes('표시되지 않은 매물은 제외'));
  change('골드 수수료','missing');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(fee().value,'5000');
  assert.equal(prices().length,1);
  click('다시 조회');
  await wait(()=>text().includes('직전 조건과 비교'));
  assert.equal(prices()[1].at(-1).feeMax,5000);
  click('직전 조건과 비교');
  await wait(()=>document.querySelector('#modal table')?.textContent.includes('수수료 1~5,000 골드'));
  click('직전 결과로 전환');
  await wait(()=>fee().value==='0');
  assert.equal(prices().length,2);
});

test('combined currency filters submit only the chosen group and restore it from history',async t=>{
  const {click,wait,change,calls}=await openWeapon(t,{quote:()=>sampleQuote(4)});
  const prices=()=>calls.filter(c=>c[0]==='price_check_quote');
  click('거래소 검색 조건');
  const select=()=>document.querySelector('select[aria-label="매물 가격 화폐"]');
  await wait(select);
  for (const group of ['exalted_divine','exalted_chaos_divine']) {
    const count=prices().length;
    change('매물 가격 화폐',group);
    await wait(()=>document.body.textContent.includes('조회 예정 · 엑잘티드·'));
    assert.equal(prices().length,count);
    click('다시 조회');
    await wait(()=>prices().length===count+1 && !document.body.textContent.includes('조회 예정'));
    assert.equal(prices().at(-1).at(-1).currency,group);
  }
  click('직전 조건과 비교');
  await wait(()=>document.querySelector('#modal table')?.textContent.includes('엑잘티드·카오스·신성한 오브'));
  click('직전 결과로 전환');
  await wait(()=>select().value==='exalted_divine');
  assert.equal(prices().length,3);
});

test('server currency, period and seller filters wait for confirmation and keep mod thresholds',async t=>{
  const {click,wait,change,calls}=await openWeapon(t,{quote:()=>sampleQuote(4)});
  const prices=()=>calls.filter(c=>c[0]==='price_check_quote');
  click('거래소 검색 조건');
  await wait(()=>document.querySelector('select[aria-label="매물 가격 화폐"]'));
  assert(document.body.textContent.includes('이 조건에 맞는 매물을 최대 10건'));
  change('매물 가격 화폐','chaos');
  change('매물 등록 기간','3days');
  click('판매자별 한 건만 검색');
  await wait(()=>document.body.textContent.includes('조건이 변경'));
  assert(document.body.textContent.includes('조회 예정 · 카오스 오브 · 3일 · 판매자별 1건'));
  assert.equal(prices().length,1);
  click('다시 조회');
  await wait(()=>prices().length===2);
  assert.deepEqual(prices()[1].slice(1,5),prices()[0].slice(1,5));
  assert.deepEqual(prices()[1].slice(5),[false,false,{currency:'chaos',period:'3days',collapse:true}]);
  await wait(()=>document.body.textContent.includes('조회 조건 · 카오스 오브 · 3일 · 판매자별 1건'));
  click('직전 조건과 비교');
  await wait(()=>document.querySelector('#modal table')?.textContent.includes('판매자별 1건'));
  assert(document.querySelector('#modal table').textContent.includes('모든 화폐 · 전체 기간'));
  click('직전 결과로 전환');
  await wait(()=>document.querySelector('#modal select[aria-label="매물 가격 화폐"]').value==='any');
  assert.equal(prices().length,2);
});

test('the price panel uses the launcher brand and keeps saved hotkey preferences',async t=>{
  await openWeapon(t);
  assert(document.querySelector('#modal').textContent.includes('POE2 시세 조회'));
  assert(!document.body.textContent.toLowerCase().includes('exiledeck'));
  assert.equal(window.localStorage.getItem('poe.pricecheck.enabled'),'1');
});

test('gold fee follows the listing without inflating the price or inferring missing fees',async t=>{
  const prices=sampleQuote(2);
  const offers=[0,4831,undefined].map(fee=>({...prices.rows[0],fee,details:{'type.ilvl':'아이템 레벨 80'}}));
  const {click,wait}=await openWeapon(t,{quote:()=>({...prices,rows:offers})});
  const text=()=>document.querySelector('#modal').textContent;
  assert.deepEqual([...document.querySelectorAll('#modal span')].map(s=>s.textContent).filter(s=>s.startsWith('수수료 ')),
    ['수수료 0 골드','수수료 4,831 골드']);
  click('매물 상세 비교');
  await wait(()=>text().includes('매물 1/3 · 수수료 0 골드'));
  click('다음 매물');
  await wait(()=>text().includes('매물 2/3 · 수수료 4,831 골드'));
  click('다음 매물');
  await wait(()=>text().includes('매물 3/3'));
  assert(!text().includes('매물 3/3 · 수수료'));
  assert(text().includes('중앙값 2'));
});

test('listing comparisons match stat IDs and follow the time filter and expiry without a fetch', async t => {
  let now = 1900000000000;
  t.mock.method(Date, 'now', () => now);
  const old = {currency:'카오스 오브', amount:3, priceType:'~price', mirrored:true, sanctified:true, details:{
    'explicit.stat_4220027924':'냉기 저항 15% · S7', 'explicit.stat_3299347043':'생명력 최대치 100 · P2'}};
  const fresh = {currency:'카오스 오브', amount:4, details:{'type.ilvl':'아이템 레벨 79'}};
  const { calls, click, wait } = await openWeapon(t, {quote:()=>({
    checkedAt:now/1000, rows:[old, {currency:'신성한 오브',amount:1.5,priceType:'~b/o',fee:900}, fresh], recent:{rows:[fresh]}
  })});
  const count = calls.length;
  const has = text => document.querySelector('#modal').textContent.includes(text);
  click('매물 상세 비교');
  await wait(()=>has('매물 1/3'));
  const price = () => [...document.querySelectorAll('#modal strong')]
    .find(el => el.parentElement.textContent.includes('현재 매물 가격'))?.textContent;
  assert.equal(price(), '3 카오스 오브');
  assert(has('매물 1/3 · 고정가 · 복제됨 · 축성됨'));
  const rowOf = text => [...document.querySelectorAll('#modal button')]
    .find(b => b.textContent.includes(text)).closest('[flow-children="row"]');
  for (const [first, last] of [['상세 닫기','다음 매물'], ['전체 선택','처음 조건'],
    ['생명력 최대치 +80','−'], ['다시 조회','닫기']]) {
    const group = rowOf(first);
    assert(group && group.textContent.includes(last), first);
  }
  assert.deepEqual([...document.querySelectorAll('#modal td')].map(c=>c.textContent), ['생명력 최대치 +80','생명력 최대치 100 · P2']);
  assert(has('냉기 저항 15% · S7'));
  click('다음 매물');
  await wait(()=>has('상세 수치를 확인할 수 없습니다'));
  assert.equal(price(), '1.5 신성한 오브');
  assert(!has('매물 2/3 · 즉시 구입 · 복제됨'));
  assert(has('매물 2/3 · 즉시 구입') && has('3 카오스 오브 · 고정가'));
  assert(!has('냉기 저항'));
  click('이전 매물');
  await wait(()=>has('매물 1/3'));
  assert.equal(price(), '3 카오스 오브');
  click('조회 당시 24시간');
  await wait(()=>has('매물 상세 비교') && !has('냉기 저항'));
  assert.equal(price(), undefined);
  click('매물 상세 비교');
  await wait(()=>has('매물 1/1') && has('아이템 레벨 79'));
  assert.equal(price(), '4 카오스 오브');
  assert(!has('다음 매물'));
  now += 180000;
  window.dispatchEvent(new window.Event('focus'));
  await wait(()=>has('가격 유효 시간이 지났습니다'));
  assert(!has('아이템 레벨 79'));
  assert.equal(price(), undefined);
  assert.equal(calls.length,count);
});

test('missing gem quality and zero quality mean different price filters',async t=>{
  const item={label:'가스 화살',baseLabel:'가스 화살',rarity:'Gem',level:18,selected:[],mods:[]};
  const h=await mountOverlay(t,{capture:n=>({serial:n,market:'kakao',item:{...item,quality:n===1?null:0}}),
    quote:()=>sampleQuote(4)});
  h.click('한글 시세 조회');
  await h.wait(()=>h.events.size);
  const has=s=>document.querySelector('#modal').textContent.includes(s);
  h.fire('L5');
  await h.wait(()=>has('퀄리티 조건 없음'));
  h.fire('L5');
  await h.wait(()=>!h.side);
  h.fire('L5');
  await h.wait(()=>has('퀄리티 0%'));
  assert(!has('퀄리티 조건 없음'));
});

test('gem comparisons put active sockets first and pair level and quality without more searches', async t => {
  const {click,wait,fire,events,calls} = await mountOverlay(t,{
    item:{label:'가스 화살',baseLabel:'가스 화살',rarity:'Gem',level:18,quality:20,selected:[0],
      mods:[{id:'misc.gem_sockets',label:'젬 소켓 2개',minimum:2,roll:2}]},
    quote:()=>({checkedAt:Date.now()/1000,rows:[{amount:9,currency:'엑잘티드 오브',details:{
      'misc.gem_level':'젬 레벨 18','type.quality':'퀄리티 20%','misc.gem_sockets':'젬 소켓 4개'}}]})
  });
  click('한글 시세 조회');
  await wait(()=>events.size);
  fire('L5');
  await wait(()=>document.body.textContent.includes('매물 상세 비교'));
  click('매물 상세 비교');
  await wait(()=>document.querySelector('#modal td'));
  assert.deepEqual([...document.querySelectorAll('#modal td')].map(c=>c.textContent),
    ['젬 소켓 2개','젬 소켓 4개','젬 레벨 18','젬 레벨 18','퀄리티 20%','퀄리티 20%']);
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,1);
});

test('jump to a listing by its price and position without another request',async t=>{
  const rows=[2,4,4,7,9].map((amount,i)=>({amount,currency:'카오스 오브',
    fee:i===2?300:undefined,
    details:i===4?undefined:{'type.ilvl':'아이템 레벨 '+(70+i)}}));
  const {click,change,wait,calls}=await openWeapon(t,{quote:()=>({rows,checkedAt:Date.now()/1000})});
  const has=s=>document.querySelector('#modal').textContent.includes(s);
  click('매물 상세 비교');
  await wait(()=>has('매물 1/5'));
  const prices=document.querySelector('select[aria-label="매물 바로 선택"]').options;
  assert(!prices[1].textContent.includes('수수료'));
  assert(prices[2].textContent.includes('수수료 300 골드'));
  change('매물 바로 선택','2');
  await wait(()=>has('매물 3/5') && has('아이템 레벨 72'));
  change('매물 바로 선택','missing');
  await new Promise(resolve=>setImmediate(resolve));
  assert(has('매물 3/5'));
  change('매물 바로 선택','4');
  await wait(()=>has('매물 5/5') && has('상세 수치를 확인할 수 없습니다'));
  click('다음 매물');
  await wait(()=>has('매물 1/5'));
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,1);
});

test('long listing details prioritize shared mods and reset pages across navigation and reopens', async t => {
  const details = Object.fromEntries(Array.from({length: 15}, (_,i) => ['other'+i, '추가옵션 '+i+'번']));
  details['explicit.stat_3299347043'] = '생명력 최대치 123';
  const price = {currency:'카오스 오브', amount:2};
  const {calls, click, wait} = await openWeapon(t, {quote:()=>({
    checkedAt:Date.now()/1000, rows:[price, {...price, details}, {...price, details:{'type.ilvl':'아이템 레벨 75'}}]
  })});
  const count = calls.length;
  const has = text => document.querySelector('#modal').textContent.includes(text);
  click('매물 상세 비교');
  await wait(()=>has('매물 2/3') && has('항목 1/4') && has('생명력 최대치 123'));
  assert(!has('추가옵션 3번'));
  assert(has('선택한 조건 중 1개는'));
  click('이전 항목');
  await wait(()=>has('항목 4/4'));
  click('이전 항목');
  await wait(()=>has('항목 3/4'));
  click('다음 항목');
  await wait(()=>has('항목 4/4'));
  click('첫 항목으로');
  await wait(()=>has('항목 1/4'));
  for (let i=2; i<=4; i++) {
    click('다음 항목');
    await wait(()=>has('항목 '+i+'/4'));
  }
  assert(has('추가옵션 14번'));
  click('첫 항목으로');
  await wait(()=>has('항목 1/4'));
  click('다음 항목');
  await wait(()=>has('항목 2/4'));
  click('다음 매물');
  await wait(()=>has('아이템 레벨 75') && !has('다음 항목'));
  assert(has('선택한 조건 중 2개는'));
  click('이전 매물');
  await wait(()=>has('항목 1/4'));
  click('상세 닫기');
  await wait(()=>has('매물 상세 비교') && !has('생명력 최대치 123'));
  click('매물 상세 비교');
  await wait(()=>has('항목 1/4'));
  assert.equal(calls.length, count);
});

test('the saved starting percent applies per capture and leaves socket and level thresholds intact', async t => {
  const { calls, click, wait, change, fire } = await openWeapon(t, {percent:'90'});
  assert.deepEqual(calls.at(-1), ['price_check_quote',1,'Old League',[0,1],[72,1.8,1.39,2,82]]);
  const count = calls.length;
  assert(!document.querySelector('select[aria-label="첫 조회 최소 기준"]'));
  click('조회 세부 설정');
  await wait(()=>document.querySelector('select[aria-label="첫 조회 최소 기준"]'));
  change('첫 조회 최소 기준','75');
  change('옵션·장비 수치 최소 기준','100');
  await wait(()=>document.querySelector('#modal select').value === '100');
  click('처음 조건');
  await wait(()=>document.querySelector('#modal select').value === '90');
  assert(document.body.textContent.includes('≥ 72'));
  assert.equal(calls.length,count);
  assert.equal(window.localStorage.getItem('poe.pricecheck.percent'),'75');
  click('닫기');
  await wait(()=>!document.querySelector('#modal select'));
  fire('L5');
  await wait(()=>calls.at(-1)[1] === 2);
  assert.deepEqual(calls.at(-1), ['price_check_quote',2,'Old League',[0,1],[60,1.5,1.16,2,82]]);
});

test('an unsupported stored percent falls back to 80%', async t => {
  const { calls } = await openWeapon(t, {percent:'500'});
  assert.deepEqual(calls.at(-1).at(-1), [64,1.6,1.23,2,82]);
});

test('showing only enabled thresholds keeps original search indices and does not query', async t => {
  const { calls, click, wait } = await openWeapon(t);
  const count = calls.length;
  const has = text => document.querySelector('#modal').textContent.includes(text);
  assert(has('선택한 조건만 보기'));
  click('소켓 2개');
  await wait(()=>has('검색 조건 3개'));
  click('선택한 조건만 보기');
  await wait(()=>has('모든 조건 보기'));
  assert(has('소켓 2개') && !has('초당 공격 횟수') && !has('아이템 레벨'));
  document.querySelector('button[aria-label="소켓 2개 최소값 낮추기"]').click();
  await wait(()=>!document.querySelector('button[aria-label="소켓 2개 최소값 높이기"]').disabled);
  assert.equal(calls.length, count);
  click('다시 조회');
  await wait(()=>has('가격이 표시된 매물이 없습니다'));
  assert.deepEqual(calls.at(-1), ['price_check_quote',1,'Old League',[0,1,3],[64,1.6,1.23,1,82]]);
  assert(has('모든 조건 보기'));
  click('전체 해제');
  await wait(()=>has('검색 조건 0개'));
  assert(has('아이템 레벨') && has('초당 공격 횟수'));
  click('아이템 레벨');
  await wait(()=>has('검색 조건 1개'));
  assert(has('소켓 2개'));
  click('선택한 조건만 보기');
  await wait(()=>!has('소켓 2개'));
  click('아이템 레벨');
  await wait(()=>has('검색 조건 0개') && has('소켓 2개'));
  assert.equal(calls.length, count+1);
});

test('a quote expires on screen without a refetch, and re-query uses the same criteria', async t => {
  let now = 1900000000000;
  t.mock.method(Date, 'now', () => now);
  const {calls, click, wait} = await openWeapon(t, {
    quote: () => ({checkedAt: now/1000-5, rows:[{currency:'카오스 오브',amount:3}],
                   groups:[{currency:'카오스 오브',count:1,low:3,median:3}]}),
  });
  const shown = text => document.querySelector('#modal').textContent.includes(text);
  await wait(()=>shown('중앙값 3'));
  const n = calls.length;
  now += 174000;
  window.dispatchEvent(new window.Event('focus'));
  await new Promise(resolve=>setImmediate(resolve));
  assert(shown('중앙값 3'));
  now += 1000;
  window.dispatchEvent(new window.Event('focus'));
  await wait(()=>shown('가격 유효 시간이 지났습니다'));
  assert(!shown('중앙값 3'));
  assert.equal(calls.length, n);
  click('다시 조회');
  await wait(()=>shown('중앙값 3'));
  assert.deepEqual(calls.at(-1), calls[n-1]);
  assert.equal(calls.length, n+1);
});

test('currency expiry uses a single timeout and cancels it when the modal closes', async t => {
  let now = 1900000000000;
  t.mock.method(Date, 'now', () => now);
  const { calls, wait, click, events, fire } = await mountOverlay(t, {
    item:{label:'신성한 오브', baseLabel:'신성한 오브', rarity:'Currency', selected:[], mods:[], stack:1},
    quote:(_id,_l,_s,_m,estimate)=>estimate ? {exchange:{currency:'엑잘티드 오브', amount:80, total:80, checkedAt:now/1000-40}} : {rows:[],matches:0},
  });
  const timers = new Map();
  t.mock.method(window, 'setTimeout', (fn, delay) => {
    assert.equal(delay, 260000);
    timers.set(fn, delay);
    return fn;
  });
  t.mock.method(window, 'clearTimeout', key => timers.delete(key));
  click('한글 시세 조회');
  await wait(()=>events.size);
  fire('L5');
  await wait(()=>document.querySelector('#modal').textContent.includes('오프라인 포함 조회'));
  click('poe.ninja 환산');
  await wait(()=>timers.size === 1);
  const n = calls.length;
  const [expire] = timers.keys();
  timers.delete(expire);
  now += 260000;
  expire();
  await wait(()=>document.body.textContent.includes('가격 유효 시간이 지났습니다'));
  assert(!document.body.textContent.includes('poe.ninja 추정가'));
  assert.equal(timers.size,0);
  assert.equal(calls.length,n);
  click('다시 조회');
  await wait(()=>timers.size === 1);
  click('닫기');
  await wait(()=>!timers.size);
  assert.equal(calls.length,n+1);
});

for (const stack of [false, true]) test('only manual broadening changes ' + (stack ? 'availability' : 'corruption'), async t => {
  const {click,events,wait,fire,calls} = await mountOverlay(t,{
    item:{label:stack?'빙하 룬':'희귀 활',baseLabel:stack?'빙하 룬':'이중시위 활',rarity:stack?'Currency':'Rare',
      selected:[],mods:[],stack:stack?3:undefined,corrupted:!stack},
    quote:(_id,_league,_selected,_mins,estimate,broader)=>({
      rows:broader?[{currency:'엑잘티드 오브',amount:2,corrupted:stack?undefined:false}]:[],
      matches:broader?1:0,checkedAt:Date.now()/1000})
  });
  click('한글 시세 조회');
  await wait(()=>events.size);
  fire('L5');
  const text=()=>document.querySelector('#modal').textContent;
  const expand=stack?'오프라인 포함 조회':'타락 구분 없이 조회';
  await wait(()=>text().includes(expand));
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,1);
  click(expand);
  await wait(()=>text().includes('2 엑잘티드 오브'));
  assert(text().includes(stack?'오프라인 포함 ·':'2 엑잘티드 오브 · 미타락'));
  assert.deepEqual(calls.filter(c=>c[0]==='price_check_quote').at(-1).slice(5),[false,true]);
  click(stack?'거래 가능한 매물만 조회':'원래 타락 조건으로 조회');
  await wait(()=>text().includes(expand));
  assert(!text().includes('2 엑잘티드 오브'));
});

test('mirrored and sanctified conditions stay visible when corruption broadens', async t=>{
  const {click,wait}=await openWeapon(t,{item:{...weapon,mirrored:true,sanctified:true}});
  const text=()=>document.querySelector('#modal').textContent;
  assert(text().includes('복제됨 · 축성됨'));
  click('타락 구분 없이 조회');
  await wait(()=>text().includes('원래 타락 조건으로 조회'));
  assert(text().includes('옵션·필터 초기화') && !text().includes('처음 조건'));
  assert(text().includes('복제됨 · 축성됨'));
});

test('official-only stacks can include offline listings without an unsupported conversion',async t=>{
  const {click,wait,events,fire,calls}=await mountOverlay(t,{
    item:{label:'균열 파편',baseLabel:'균열 파편',rarity:'Currency',selected:[],mods:[],stack:9,officialOnly:true},
    quote:(_id,_league,_sel,_min,estimate,wide)=>wide?sampleQuote(8):{rows:[],matches:0}
  });
  click('한글 시세 조회');
  await wait(()=>events.size);
  fire('L5');
  const text=()=>document.querySelector('#modal').textContent;
  await wait(()=>text().includes('오프라인 포함 조회'));
  assert(text().includes('보유 9개') && !text().includes('poe.ninja'));
  click('오프라인 포함 조회');
  await wait(()=>text().includes('중앙값 8'));
  assert(!text().includes('poe.ninja'));
  assert.deepEqual(calls.at(-1).slice(5),[false,true]);
});

test('a rune starts on official listings, keeps stock separate, and estimates only on command', async t => {
  const {click,events,wait,fire,calls} = await mountOverlay(t,{
    item:{label:'빙하 룬',baseLabel:'빙하 룬',rarity:'Currency',selected:[],mods:[],stack:3,maxStack:10},
    quote:(_id,_league,_selected,_mins,estimate)=>estimate
      ? {exchange:{amount:5,total:15,currency:'카오스 오브',checkedAt:Date.now()/1000}}
      : {rows:[{currency:'엑잘티드 오브',amount:2,stock:7}],matches:1,checkedAt:Date.now()/1000}
  });
  click('한글 시세 조회');
  await wait(()=>events.size);
  fire('L5');
  const text=()=>document.querySelector('#modal').textContent;
  await wait(()=>text().includes('등록 수량 7개'));
  assert(text().includes('글로벌 거래소') && text().includes('보유 3개'));
  assert(text().includes('2 엑잘티드 오브') && !text().includes('합계'));
  assert(!text().includes('최대 중첩'));
  assert(text().includes('최대 3분'));
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,1);
  click('poe.ninja 환산');
  await wait(()=>text().includes('15 카오스 오브'));
  assert(text().includes('최대 중첩 10개 추정가 · 50 카오스 오브'));
  assert(!text().includes('글로벌 거래소') && !text().includes('등록 수량'));
  click('다시 조회');
  await wait(()=>calls.filter(c=>c[0]==='price_check_quote').length===3 && text().includes('최대 5분'));
  assert.equal(calls.at(-1)[5],true);
  click('공식 매물 보기');
  await wait(()=>text().includes('등록 수량 7개'));
  assert(!text().includes('15 카오스 오브'));
});

test('offline results survive a ninja round trip without a duplicate official request',async t=>{
  const {click,wait,events,fire,calls}=await mountOverlay(t,{
    item:{label:'빙하 룬',baseLabel:'빙하 룬',rarity:'Currency',selected:[],mods:[],stack:1},
    quote:(_id,_league,_sel,_min,estimate,broader)=>estimate ? {error:'환산 불가'} :
      broader ? sampleQuote(7) : {rows:[],matches:0}
  });
  const has=s=>document.querySelector('#modal').textContent.includes(s);
  click('한글 시세 조회');
  await wait(()=>events.size);
  fire('L5');
  await wait(()=>has('오프라인 포함 조회'));
  click('오프라인 포함 조회');
  await wait(()=>has('중앙값 7'));
  click('poe.ninja 환산');
  await wait(()=>has('환산 불가'));
  click('공식 매물 보기');
  await wait(()=>has('이전 결과') && has('중앙값 7'));
  assert(has('거래 가능한 매물만 조회'));
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,3);
});

for (const firstPrice of [false,true]) test('return from estimate preserves the new filter, initial offer '+firstPrice,async t=>{
  let failRefresh=false;
  const {click,change,wait,calls,events,fire}=await mountOverlay(t,{
    item:{label:'빙하 룬',baseLabel:'빙하 룬',rarity:'Currency',selected:[],mods:[],stack:1},
    quote:(_id,_l,_s,_m,estimate,_wide,opts)=>estimate
      ? failRefresh ? {error:'환산 갱신 실패'} : {exchange:{checkedAt:Date.now()/1000,currency:'카오스 오브',amount:3,total:3}}
      : opts ? sampleQuote(7) : firstPrice ? sampleQuote(2) : {rows:[],matches:0}
  });
  const has=s=>document.querySelector('#modal').textContent.includes(s);
  click('한글 시세 조회');
  await wait(()=>events.size);
  fire('L5');
  const first=()=>has(firstPrice?'중앙값 2':'오프라인 포함 조회');
  await wait(first);
  click('poe.ninja 환산');
  await wait(()=>has('공식 매물 보기'));
  click('공식 매물 보기');
  await wait(first);
  click('거래소 검색 조건');
  await wait(()=>document.querySelector('select[aria-label="매물 등록 기간"]'));
  change('매물 등록 기간','3days');
  await wait(()=>has('조회 예정'));
  click('다시 조회');
  await wait(()=>has('중앙값 7'));
  if (firstPrice) assert(has('직전 조건과 비교'));
  click('poe.ninja 환산');
  await wait(()=>has('공식 매물 보기'));
  click('공식 매물 보기');
  await wait(()=>has('중앙값 7') && has('조회 조건 · 모든 화폐 · 3일'));
  const lookups=calls.filter(c=>c[0]==='price_check_quote');
  assert.equal(lookups.length,4);
  // Two successful official prices take both history slots, so the estimate is fetched again.
  assert.equal(lookups.filter(c=>c[5]).length,firstPrice?2:1);
  click('poe.ninja 환산');
  await wait(()=>has('공식 매물 보기'));
  failRefresh=true;
  click('다시 조회');
  await wait(()=>has('환산 갱신 실패'));
  click('이전 결과');
  await wait(()=>!has('환산 갱신 실패'));
  click('공식 매물 보기');
  await wait(()=>has('중앙값 7') && has('조회 조건 · 모든 화폐 · 3일'));
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,5);
});

test('a rune estimate keeps the swapped official quote available without a fourth lookup',async t=>{
  const {click,change,wait,calls,events,fire}=await mountOverlay(t,{
    item:{label:'빙하 룬',baseLabel:'빙하 룬',rarity:'Currency',selected:[],mods:[],stack:1},
    quote:(_id,_l,_s,_m,estimate,_wide,opts)=>estimate
      ? {exchange:{checkedAt:Date.now()/1000,currency:'카오스 오브',amount:3,total:3}}
      : sampleQuote(opts ? 7 : 2)
  });
  const has=s=>document.querySelector('#modal').textContent.includes(s);
  click('한글 시세 조회');
  await wait(()=>events.size);
  fire('L5');
  await wait(()=>has('중앙값 2'));
  click('거래소 검색 조건');
  await wait(()=>document.querySelector('select[aria-label="매물 등록 기간"]'));
  change('매물 등록 기간','3days');
  await wait(()=>has('조회 예정'));
  click('다시 조회');
  await wait(()=>has('중앙값 7'));
  click('직전 조건과 비교');
  await wait(()=>has('직전 결과로 전환'));
  click('직전 결과로 전환');
  await wait(()=>has('중앙값 2'));
  click('poe.ninja 환산');
  await wait(()=>has('공식 매물 보기') && !has('시세를 조회하고 있습니다'));
  click('공식 매물 보기');
  await wait(()=>has('중앙값 2'));
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,3);
  assert(!has('조회 조건 · 모든 화폐 · 3일'));
});

test('offline availability retains the currency and estimates never receive a market restriction',async t=>{
  const h=await mountOverlay(t,{
    item:{label:'빙하 룬',baseLabel:'빙하 룬',rarity:'Currency',selected:[],mods:[],stack:1},
    quote:(_id,_l,_s,_m,estimate,wide)=>estimate?{error:'환산 불가'}:wide?sampleQuote(7):{rows:[],matches:0}
  });
  const {click,wait,change,calls}=h;
  const has=s=>document.querySelector('#modal').textContent.includes(s);
  click('한글 시세 조회');
  await wait(()=>h.events.size);
  h.fire('L5');
  await wait(()=>has('오프라인 포함 조회'));
  click('거래소 검색 조건');
  await wait(()=>has('매물 가격 화폐') || document.querySelector('select[aria-label="매물 가격 화폐"]'));
  change('매물 가격 화폐','chaos');
  await wait(()=>has('조회 예정'));
  click('다시 조회');
  await wait(()=>has('오프라인 포함 조회'));
  click('오프라인 포함 조회');
  await wait(()=>has('중앙값 7'));
  assert.deepEqual(calls.at(-1).slice(5),[false,true,{currency:'chaos',period:'any',collapse:false}]);
  click('poe.ninja 환산');
  await wait(()=>has('환산 불가'));
  assert.deepEqual(calls.at(-1).slice(5),[true]);
  assert(!has('조회 조건 · 카오스 오브'));
  click('공식 매물 보기');
  await wait(()=>has('중앙값 7') && has('조회 조건 · 카오스 오브'));
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,4);
});

test('rune pricing cooldowns are independent and switching back does not issue a blocked request', async t => {
  const {click,wait,events,fire,calls,change} = await mountOverlay(t,{
    item:{label:'빙하 룬',baseLabel:'빙하 룬',rarity:'Currency',selected:[],mods:[],stack:1},
    quote:(_id,_league,_sel,_min,estimate)=>({error:estimate?'환산 한도':'공식 한도',retryAfter:30})
  });
  click('한글 시세 조회');
  await wait(()=>events.size);
  fire('L5');
  const has = s => document.querySelector('#modal').textContent.includes(s);
  await wait(()=>has('공식 한도'));
  click('poe.ninja 환산');
  await wait(()=>has('환산 한도'));
  click('공식 매물 보기');
  await wait(()=>has('공식 한도'));
  click('거래소 검색 조건');
  await wait(()=>document.querySelector('select[aria-label="매물 가격 화폐"]'));
  change('매물 가격 화폐','divine');
  await wait(()=>has('조회 예정'));
  click('다시 조회');
  await wait(()=>has('조회 조건 · 신성한 오브') && has('공식 한도'));
  click('poe.ninja 환산');
  await wait(()=>has('환산 한도'));
  assert([...document.querySelectorAll('button')].find(b=>b.textContent.includes('다시 조회')).disabled);
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,3);
});

test('a missing exchange unit fallback is explicit and does not change the saved setting',async t=>{
  const {click,change,wait,events,fire}=await mountOverlay(t,{
    item:{label:'빙하 룬',baseLabel:'빙하 룬',rarity:'Currency',selected:[],mods:[],stack:10,maxStack:10},
    quote:(_id,_league,_sel,_min,estimate)=>estimate ?
      {exchange:{currency:'카오스 오브',amount:3,total:30}} : {rows:[],matches:0}
  });
  click('한글 시세 조회');
  await wait(()=>events.size);
  click('조회 세부 설정');
  await wait(()=>document.querySelector('select[aria-label="화폐·룬 표시 단위"]'));
  change('화폐·룬 표시 단위','divine');
  fire('L5');
  await wait(()=>document.body.textContent.includes('오프라인 포함 조회'));
  click('poe.ninja 환산');
  await wait(()=>document.body.textContent.includes('신성한 오브 환산값이 없어 카오스 오브 기준'));
  assert(document.body.textContent.includes('최대 중첩 10개 합계'));
  assert.equal(document.body.textContent.match(/30 카오스 오브/g).length,1);
  assert.equal(window.localStorage.getItem('poe.pricecheck.unit'),'divine');
});

test('exchange units show alternate stack values from one response and honor the chosen unit', async t => {
  const { click, change, wait, calls, events, fire } = await mountOverlay(t, {
    item: {label:'상위 철 룬',baseLabel:'상위 철 룬',rarity:'Currency',selected:[],mods:[],stack:5,maxStack:20},
    quote: (_id,_l,_s,_m,estimate) => estimate ? { exchange: { currency:'엑잘티드 오브',amount:2,total:10,checkedAt:Date.now()/1000,
      alternatives:[{currency:'카오스 오브',amount:.5,total:2.5},{currency:'신성한 오브',amount:.025,total:.125}]}} : {rows:[],matches:0},
  });
  click('한글 시세 조회');
  await wait(()=>events.size && document.querySelector('select'));
  const before = calls.length;
  click('조회 세부 설정');
  await wait(()=>document.querySelector('select[aria-label="화폐·룬 표시 단위"]'));
  change('화폐·룬 표시 단위','divine');
  assert.equal(window.localStorage.getItem('poe.pricecheck.unit'),'divine');
  assert.equal(calls.length,before);
  fire('L5');
  await wait(()=>document.querySelector('#modal').textContent.includes('오프라인 포함 조회'));
  click('poe.ninja 환산');
  await wait(()=>document.querySelector('#modal').textContent.includes('poe.ninja 추정가'));
  const box = document.querySelector('#modal [aria-live]').textContent;
  assert(box.startsWith('0.125 신성한 오브'));
  assert(box.includes('5개 합계 · 개당 0.025 신성한 오브'));
  assert(box.includes('최대 중첩 20개 추정가 · 0.5 신성한 오브'));
  assert(box.includes('10 엑잘티드 오브') && box.includes('2.5 카오스 오브'));
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,2);
});

const sampleQuote = (amount = 3) => ({
  checkedAt:Date.now()/1000-2,
  rows:[{currency:'카오스 오브',amount}],
  groups:[{currency:'카오스 오브',low:amount,count:1,median:amount}],
});

test('exact integer prices survive formatting in both summary and listing',async t=>{
  await openWeapon(t,{quote:()=>sampleQuote(1234567890123456)});
  assert(document.querySelector('#modal').textContent.includes('중앙값 1,234,567,890,123,456'));
  assert(document.querySelector('#modal').textContent.includes('1,234,567,890,123,456 카오스 오브'));
});

test('swap two valid comparison results without requesting or mixing listing details',async t=>{
  const now=Date.now()/1000-1;
  const {click,wait,change,calls}=await openWeapon(t,{quote:(_s,_l,_i,minimums)=>({
    ...sampleQuote(minimums[0]), checkedAt:now,rows:[{amount:minimums[0],currency:'카오스 오브',details:{'type.ilvl':'아이템 레벨 80'}}]
  })});
  const has=s=>document.querySelector('#modal').textContent.includes(s);
  change('옵션·장비 수치 최소 기준','90');
  await wait(()=>has('조건이 변경'));
  click('다시 조회');
  await wait(()=>has('중앙값 72'));
  click('매물 상세 비교');
  await wait(()=>has('현재 매물 가격'));
  click('직전 조건과 비교');
  await wait(()=>has('직전 결과로 전환'));
  click('직전 결과로 전환');
  await wait(()=>has('중앙값 64') && !has('현재 매물 가격'));
  assert.equal(document.querySelector('#modal select').value,'80');
  click('직전 결과로 전환');
  await wait(()=>has('중앙값 72'));
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,2);
});

test('failed refresh after a swap restores the last displayed result first',async t=>{
  const values=[2,6];
  const {click,wait,change}=await openWeapon(t,{quote:()=>values.length?sampleQuote(values.shift()):{error:'조회 실패'}});
  const has=s=>document.querySelector('#modal').textContent.includes(s);
  change('옵션·장비 수치 최소 기준','90');
  await wait(()=>has('조건이 변경'));
  click('다시 조회');
  await wait(()=>has('중앙값 6'));
  click('직전 조건과 비교');
  await wait(()=>has('직전 결과로 전환'));
  click('직전 결과로 전환');
  await wait(()=>has('중앙값 2'));
  click('다시 조회');
  await wait(()=>has('조회 실패'));
  click('이전 결과');
  await wait(()=>has('중앙값 2'));
  assert.equal(document.querySelector('#modal select').value,'80');
});

test('refreshing the same criteria keeps a distinct comparison and restores latest prices on failure', async t => {
  const values = [1, 3, 4, null];
  const {click, wait, change, calls} = await openWeapon(t, {quote: () => {
    const n = values.shift();
    return n ? sampleQuote(n) : {error:'조회 실패'};
  }});
  const has = text => document.querySelector('#modal').textContent.includes(text);
  change('옵션·장비 수치 최소 기준','90');
  await wait(()=>has('조건이 변경'));
  click('다시 조회');
  await wait(()=>has('중앙값 3'));
  assert(has('직전 조건과 비교'));
  click('다시 조회');
  await wait(()=>has('중앙값 4'));
  assert(has('직전 조건과 비교'));
  click('직전 조건과 비교');
  await wait(()=>document.querySelector('#modal table'));
  assert.deepEqual([...document.querySelectorAll('#modal table tbody:first-of-type td')].map(c=>c.textContent),
    ['1 · 1건','4 · 1건']);
  click('다시 조회');
  await wait(()=>has('조회 실패'));
  click('이전 결과');
  await wait(()=>has('중앙값 4'));
  assert(has('직전 조건과 비교'), 'restoring a failed refresh should keep the distinct baseline');
  click('직전 조건과 비교');
  await wait(()=>document.querySelector('#modal table'));
  assert.deepEqual([...document.querySelectorAll('#modal table tbody:first-of-type td')].map(c=>c.textContent),
    ['1 · 1건','4 · 1건']);
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,4);
});

test('comparison shows raw and grouped medians side by side without mixing time windows', async t => {
  const {click, wait, change, calls} = await openWeapon(t, {quote:(_s,_l,_i,minimums)=>{
    if (minimums[0] !== 64) return sampleQuote(6);
    const rows = [1,1,1,7].map(amount=>({currency:'카오스 오브',amount}));
    return {checkedAt:Date.now()/1000-2,rows,
      groups:[{currency:'카오스 오브',low:1,count:4,median:1,distinctCount:2,distinctMedian:4}],
      recent:sampleQuote(7)};
  }});
  change('옵션·장비 수치 최소 기준','90');
  await wait(()=>document.body.textContent.includes('조건이 변경'));
  click('다시 조회');
  await wait(()=>document.body.textContent.includes('중앙값 6'));
  const n = calls.length;
  let scrolled;
  window.HTMLElement.prototype.scrollIntoView = function () { scrolled=this; };
  click('직전 조건과 비교');
  await wait(()=>document.querySelector('#modal table'));
  assert(scrolled?.contains(document.querySelector('#modal table')), 'opening comparison should reveal its rows');
  const cells = () => [...document.querySelectorAll('#modal table tbody:first-of-type td')].map(c=>c.textContent);
  assert.deepEqual(cells(),['1 · 4건','6 · 1건','4 · 2건','6 · 1건']);
  click('24시간 이내');
  await wait(()=>cells().length===2);
  assert.deepEqual(cells(),['7 · 1건','6 · 1건']);
  assert.equal(calls.length,n);
});

test('fractional DPS keeps sub-unit control above 100 and three-digit APS steps are reversible',async t=>{
  const item={...weapon,mods:[
    {id:'equipment.dps',label:'총 DPS 300.5',roll:300.5,minimum:240.4},
    {id:'equipment.aps',label:'초당 공격 횟수 1.125',roll:1.125,minimum:.9,step:.01}
  ]};
  const {click,wait,calls}=await openWeapon(t,{item,percent:'100'});
  for(const m of item.mods)document.querySelector('button[aria-label="'+m.label+' 최소값 낮추기"]').click();
  await wait(()=>document.body.textContent.includes('≥ 300.4') && document.body.textContent.includes('≥ 1.115'));
  document.querySelector('button[aria-label="초당 공격 횟수 1.125 최소값 높이기"]').click();
  await wait(()=>document.body.textContent.includes('≥ 1.125'));
  click('다시 조회');
  await wait(()=>calls.filter(c=>c[0]==='price_check_quote').length===2);
  assert.deepEqual(calls.at(-1).at(-1),[300.4,1.125]);
});

test('secondary action steps ten units, clamps to range, and leaves sockets alone', async t => {
  const { wait, click, calls } = await openWeapon(t);
  const step = label => document.querySelector('button[aria-label="'+label+'"]');
  const secondary = button => button.dispatchEvent(new window.KeyboardEvent('keydown',{key:'x',bubbles:true}));
  const minus = step('생명력 최대치 +80 최소값 낮추기');
  assert(minus.title.includes('10'));
  const n = calls.length;
  secondary(minus);
  await wait(()=>document.body.textContent.includes('≥ 54'));
  secondary(step('1초마다 생명력 2.00 재생 최소값 높이기'));
  await wait(()=>document.body.textContent.includes('≥ 1.7'));
  for (let i=0;i<6;i++) secondary(minus);
  await wait(()=>minus.disabled);
  click('소켓 2개');
  await wait(()=>document.body.textContent.includes('검색 조건 3개'));
  const socket = step('소켓 2개 최소값 낮추기');
  assert(!socket.title);
  secondary(socket);
  secondary(step('아이템 레벨 82 최소값 낮추기'));
  assert.equal(calls.length,n);
  click('다시 조회');
  await wait(()=>calls.length>n);
  assert.deepEqual(calls.at(-1).at(-1),[1,1.7,1.23,2,82]);
});

test('remaining search budget is a snapshot on priced and empty results, without extra requests', async t => {
  let requests = 0;
  const {click,wait} = await openWeapon(t, {quote:()=>[
    {...sampleQuote(2), rateLimit:{remaining:2,seconds:21600}},
    {rows:[], matches:0, rateLimit:{remaining:0,seconds:300,retryAt:Math.ceil(Date.now()/1000)+301}},
    {...sampleQuote(7), rateLimit:{remaining:3,seconds:10}},
  ][requests++]});
  const has = text=>document.querySelector('#modal').textContent.includes(text);
  assert(has('조회 당시 검색 한도 · 6시간 기준 2회 남음') && has('중앙값 2'));
  click('전체 해제');
  await wait(()=>has('조건이 변경'));
  assert(has('조회 당시 검색 한도') && requests===1);
  click('다시 조회');
  await wait(()=>has('조회 당시 검색 한도 · 5분 기준 0회 남음') && has('가격이 표시된 매물이 없습니다'));
  assert(has('재검색 예상'));
  click('다시 조회');
  await wait(()=>has('중앙값 7'));
  assert(!has('조회 당시 검색 한도'));
  assert.equal(requests,3);
});

test('the budget names the bottleneck on priced and empty listings', async t => {
  let requests = 0;
  const {click,wait} = await openWeapon(t, {quote:()=>[
    {...sampleQuote(2),rateLimit:{source:'fetch',remaining:1,seconds:10}},
    {rows:[],matches:0,rateLimit:{source:'shared',remaining:0,seconds:60,retryAt:Math.ceil(Date.now()/1000)+61}},
  ][requests++]});
  const has = text=>document.querySelector('#modal').textContent.includes(text);
  assert(has('조회 당시 매물 상세 조회 한도 · 10초 기준 1회 남음'));
  assert(!has('검색 한도'));
  click('다시 조회');
  await wait(()=>has('가격이 표시된 매물이 없습니다'));
  assert(has('조회 당시 공통 한도 · 1분 기준 시세 조회 0회 남음') && has('재검색 예상'));
  assert(!has('매물 상세 조회 한도') && !has('검색 한도'));
  assert.equal(requests,2);
});

test('league retry shows readable hours, minutes and seconds', async t => {
  const {click,wait,calls,events} = await mountOverlay(t, {leagues:()=>({error:'리그 조회 제한',retryAfter:3661})});
  click('한글 시세 조회');
  await wait(()=>events.size && document.querySelector('select'));
  click('리그 목록');
  await wait(()=>calls.some(c=>c[0]==='toast' && c[1].includes('1시간 1분 1초 후')));
  assert.equal(calls.filter(c=>c[0]==='price_check_leagues').length,1);
});

test('retry deadline blocks a duplicate search, then enables manual retry on resume', async t => {
  let now = 1900000000000, requests = 0;
  t.mock.method(Date, 'now', () => now);
  const {click, wait} = await openWeapon(t, {quote:()=>++requests === 1 ?
    {error:'거래소 조회 제한',retryAfter:3} : sampleQuote(9)});
  const retry = () => [...document.querySelectorAll('#modal button')].find(b=>b.textContent==='다시 조회');
  assert(retry().disabled);
  assert(document.body.textContent.includes('거래소 조회 제한'));
  assert(document.body.textContent.includes(new Date(now+3000).toLocaleTimeString('ko-KR',{hour12:false})));
  click('다시 조회');
  click('전체 해제');
  await wait(()=>!retry().disabled);
  click('변경 취소');
  await wait(()=>retry().disabled);
  now += 3000;
  window.dispatchEvent(new window.Event('focus'));
  await wait(()=>!retry().disabled);
  assert(document.body.textContent.includes('대기 시간이 끝났습니다'));
  assert.equal(requests,1);
  click('다시 조회');
  await wait(()=>document.body.textContent.includes('중앙값 9'));
  assert.equal(requests,2);
});

test('pressing again cancels opening a pending item and discards a late reply', async t => {
  let release;
  const h = await mountOverlay(t, {
    capture: serial => serial === 1 ? new Promise(resolve=>{ release=resolve; }) : {serial, market:'global', item:weapon},
    quote:()=>sampleQuote(12),
  });
  const {click, wait, events, calls, fire} = h;
  click('한글 시세 조회');
  await wait(()=>events.size && document.querySelector('select'));
  fire('L5');
  await wait(()=>release);
  fire('L5');
  assert.equal(h.presses,1);
  release({serial:1, market:'global', item:weapon});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(h.side,false);
  assert(!calls.some(c=>c[0]==='price_check_quote' || c[0]==='toast'));
  fire('L5');
  await wait(()=>document.body.textContent.includes('중앙값 12'));
  assert.equal(h.presses,2);
  assert.deepEqual(calls.filter(c=>c[0]==='price_check_quote').map(c=>c[1]), [2]);
});

test('a retry after midnight shows the local date and advises recapture for a long wait', async t => {
  let now = new Date(2026, 0, 31, 23, 59, 59).getTime();
  t.mock.method(Date, 'now', () => now);
  const {calls, wait} = await openWeapon(t, {quote:()=>({error:'거래소 조회 제한',retryAfter:600})});
  const next = new Date(now+600000);
  const message = () => document.querySelector('#modal [role=status]').textContent;
  assert(message().includes('요청 당시 대기 10분'));
  assert(message().includes(next.toLocaleDateString('ko-KR')));
  assert(message().includes(next.toLocaleTimeString('ko-KR',{hour12:false})));
  const n = calls.length;
  now += 600000;
  window.dispatchEvent(new window.Event('focus'));
  await wait(()=>message().includes('대기 시간이 끝났습니다'));
  assert(message().includes('아이템을 다시 선택'));
  assert.equal(calls.length,n);
});

test('cancelling a league reload during a market switch cannot restore the wrong list',async t=>{
  let finish, hits=0;
  const kakao={market:'kakao',choices:[{data:'Season',label:'한글 시즌'}]};
  const {click,change,wait,events}=await mountOverlay(t,{
    leagues:()=>++hits===1?kakao:new Promise(resolve=>{finish=resolve;})
  });
  const list=()=>document.querySelector('select[aria-label="거래 리그"]');
  click('한글 시세 조회');
  await wait(()=>events.size && list());
  click('리그 목록');
  await wait(()=>list().textContent.includes('한글 시즌'));
  click('리그 목록');
  await wait(()=>finish);
  change('거래소','global');
  await wait(()=>!list().textContent.includes('한글 시즌'));
  click('한글 시세 조회');
  await wait(()=>!events.size);
  click('한글 시세 조회');
  await wait(()=>events.size && list());
  finish(kakao);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(document.querySelector('select[aria-label="거래소"]').value,'global');
  assert(!list().textContent.includes('한글 시즌'));
});

test('league refresh failure preserves choices only for the current market', async t => {
  let hits = 0;
  const {click,change,wait,calls} = await mountOverlay(t, {leagues: () => ++hits === 1
    ? {market:'kakao',choices:[{data:'Season',label:'한글 시즌'}]} : {error:'연결 실패'}});
  click('한글 시세 조회');
  await wait(()=>document.querySelector('select'));
  const list = () => document.querySelector('select[aria-label="거래 리그"]').textContent;
  click('리그 목록');
  await wait(()=>list().includes('한글 시즌'));
  click('리그 목록');
  await wait(()=>calls.some(c=>c[0]==='toast'));
  assert(list().includes('한글 시즌'));
  change('거래소','global');
  await wait(()=>hits===3 && !list().includes('한글 시즌'));
});

test('official labels follow the final market, while searches and storage use league IDs', async t => {
  let finish;
  const {click,change,wait,calls,events,fire} = await mountOverlay(t, {
    leagues: mode => mode === 'auto' ? new Promise(resolve => {finish=resolve;}) :
      {market:mode,choices:[{data:'HC Season', label:mode === 'kakao' ? '하드코어 새 시즌':'HC Season'}]},
  });
  click('한글 시세 조회');
  await wait(()=>events.size && document.querySelector('select'));
  click('리그 목록');
  await wait(()=>finish);
  change('거래소','kakao');
  finish({market:'global',choices:[{data:'Old',label:'stale'}]});
  const list = () => document.querySelector('select[aria-label="거래 리그"]');
  await wait(()=>list().textContent.includes('하드코어 새 시즌'));
  assert(!list().textContent.includes('stale'));
  assert.deepEqual(calls.filter(c=>c[0]==='price_check_leagues').map(c=>c[1]), ['auto','kakao']);
  change('거래 리그','HC Season');
  assert.equal(window.localStorage.getItem('poe.pricecheck.league'),'HC Season');
  fire('L5');
  await wait(()=>document.querySelector('#modal').textContent.includes('하드코어 새 시즌'));
  await wait(()=>calls.some(c=>c[0]==='price_check_quote'));
  assert.equal(calls.find(c=>c[0]==='price_check_quote')[2],'HC Season');
  click('닫기');
  change('거래소','global');
  await wait(()=>list().selectedOptions[0]?.textContent === 'HC Season');
  assert(!list().textContent.includes('하드코어'));
});

test('an in-flight league list survives hotkey changes but never toasts after disabling the overlay', async t => {
  let finish;
  const {click, change, wait, calls, events} = await mountOverlay(t, {
    leagues: () => new Promise(resolve => { finish = resolve; }),
  });
  click('한글 시세 조회');
  await wait(()=>events.size && document.querySelector('select'));
  click('리그 목록');
  await wait(()=>finish);
  change('단축키', 'R5');
  await wait(()=>calls.at(-1)[1] === 'R5');
  finish({market:'kakao',choices:[{data:'New League',label:'New League'}]});
  await wait(()=>document.body.textContent.includes('리그 목록 불러오기'));
  const list = document.querySelector('select[aria-label="거래 리그"]');
  assert(list.textContent.includes('New League'));
  assert.equal(list.value, 'Old League');
  assert.equal(calls.filter(c=>c[0]==='price_check_leagues').length,1);
  finish = undefined;
  click('리그 목록');
  await wait(()=>finish);
  click('한글 시세 조회');
  await wait(()=>!events.size);
  finish({error:'뒤늦은 오류'});
  await new Promise(resolve=>setImmediate(resolve));
  assert(!calls.some(c=>c[0]==='toast'));
});

test('the capture lifetime includes sleep and is not renewed by a fresh price', async t => {
  let now = 1900000000000;
  t.mock.method(Date, 'now', () => now);
  const {click,wait,calls} = await openWeapon(t, {
    capture: serial => ({serial, market:'global', item:weapon, expiresAt:now/1000+300}),
    quote:()=>sampleQuote(8),
  });
  const content = () => document.querySelector('#modal').textContent;
  now += 299000;
  window.dispatchEvent(new window.Event('focus'));
  await wait(()=>content().includes('가격 유효 시간이 지났습니다'));
  click('다시 조회');
  await wait(()=>content().includes('중앙값 8'));
  const n = calls.length;
  now += 1000;
  document.dispatchEvent(new window.Event('visibilitychange'));
  await wait(()=>content().includes('아이템을 다시 선택'));
  assert(!content().includes('중앙값 8'));
  assert(!content().includes('다시 조회'));
  assert(!content().includes('이전 결과'));
  click('닫기');
  await wait(()=>!content());
  assert.equal(calls.length,n);
});

test('unknown ages are not presented as old or as zero search matches',async t=>{
  const now=Math.floor(Date.now()/1000);
  const {click,wait,calls}=await openWeapon(t,{quote:()=>({checkedAt:now,matches:3,
    rows:[undefined,now+1,now-90000].map(indexed=>({amount:3,currency:'카오스 오브',indexed})),
    recent:{rows:[],groups:[]}})});
  const has=s=>document.querySelector('#modal').textContent.includes(s);
  click('24시간 이내');
  await wait(()=>has('시각을 확인할 수 없는 2건'));
  assert(!has('타락 구분 없이 조회'));
  click('24시간 이내');
  await wait(()=>!has('시각을 확인할 수 없는'));
  assert.equal(document.querySelector('#modal').textContent.match(/시간 미상/g)?.length,2);
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,1);
});

test('fixed price does not borrow negotiable or unknown prices',async t=>{
  const one=sampleQuote(1);
  const {click,wait}=await openWeapon(t,{quote:()=>({
    ...one,rows:[one.rows[0],{...one.rows[0],amount:3,priceType:'~price'},
      {...one.rows[0],amount:7,priceType:'~b/o',fee:10},{...one.rows[0],amount:5,priceType:'~b/o',fee:10},{...one.rows[0],amount:4,priceType:'~b/o'}],
    groups:[{...one.groups[0],count:4,median:4}],recent:one
  })});
  const text=()=>document.querySelector('#modal').textContent;
  assert(text().includes('다음 호가 3 · 즉시 구입 최저가 5'));
  click('조회 당시 24시간');
  await wait(()=>!text().includes('즉시 구입 최저가'));
});

test('next distinct asking price stays within currency and visible time range',async t=>{
  const one=sampleQuote(1);
  const {click,wait,calls}=await openWeapon(t,{quote:()=>({
    ...one,rows:[1,8,1,5].map(amount=>({...one.rows[0],amount})).concat({amount:2,currency:'신성한 오브'}),
    groups:[{...one.groups[0],count:4,median:3}],recent:one
  })});
  const text=()=>document.querySelector('#modal').textContent;
  assert(text().includes('최저가 2건 · 다음 호가 5'));
  click('조회 당시 24시간');
  await wait(()=>!text().includes('다음 호가'));
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,1);
});

test('unusual asking prices follow the visible sample and skip an intentional currency choice',async t=>{
  const common={currency:'신성한 오브',amount:32};
  const cheap={currency:'확장의 오브',amount:29};
  const unusual={currency:'제왕의 오브',amount:30};
  const rows=[common,cheap,unusual,unusual,unusual];
  const {click,wait,calls,change}=await openWeapon(t,{quote:(_id,_l,_s,_m,_ex,_wide,opts)=>opts
    ? {rows:Array(4).fill(unusual),checkedAt:Date.now()/1000}
    : {rows,recent:{rows:rows.slice(0,4)},checkedAt:Date.now()/1000}});
  const text=()=>document.querySelector('#modal').textContent;
  assert(text().includes('5건 중 3건은 드문 화폐'));
  click('조회 당시 24시간');
  await wait(()=>text().includes('최근 4건') && !text().includes('드문 화폐'));
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,1);
  click('거래소 검색 조건');
  await wait(()=>document.querySelector('select[aria-label="매물 가격 화폐"]'));
  change('매물 가격 화폐','regal');
  await wait(()=>text().includes('조회 예정'));
  click('다시 조회');
  await wait(()=>text().includes('조회 조건 · 제왕의 오브') && text().includes('낮은 호가 4건'));
  assert(!text().includes('드문 화폐'));
});

test('a single seller warning follows the displayed currency sample and time filter',async t=>{
  const sample=sampleQuote(4);
  const {click,wait,calls}=await openWeapon(t,{quote:()=>({
    ...sample,rows:Array(4).fill(sample.rows[0]),recent:sample,
    groups:[{...sample.groups[0],count:4,singleSellerCount:3,sellerCount:2}]
  })});
  const text=()=>document.querySelector('#modal').textContent;
  assert(text().includes('한 판매자의 매물이 4건 중 3건'));
  assert(text().includes('판매자 2명'));
  click('조회 당시 24시간');
  await wait(()=>!text().includes('한 판매자') && text().includes('비교할 매물이 적습니다'));
  assert(!text().includes('판매자 2명'));
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,1);
});

test('excluded prices never look like a zero-match search or suggest changing a valid filter', async t => {
  let attempts=0;
  const {click,wait}=await openWeapon(t,{quote:()=> ++attempts===1
    ? {rows:[],matches:null,excluded:2,checkedAt:Date.now()/1000} : {...sampleQuote(3), excluded:1}});
  const text=()=>document.querySelector('#modal').textContent;
  assert(text().includes('가격을 확인할 수 없습니다') && !text().includes('기준 낮추기'));
  assert(text().includes('최신 매물을 요청') && !text().includes('분간 재사용'));
  click('다시 조회');
  await wait(()=>text().includes('1건은 계산에서 제외'));
  assert(text().includes('중앙값 3'));
});

test('zero offers under restrictions lets me remove just the server filters and cancel it',async t=>{
  const {click,change,wait,calls}=await openWeapon(t);
  const text=()=>document.querySelector('#modal').textContent;
  click('거래소 검색 조건');
  await wait(()=>document.querySelector('select[aria-label="매물 등록 기간"]'));
  change('매물 등록 기간','1hour');
  change('골드 수수료','2500');
  await wait(()=>text().includes('조회 예정'));
  click('다시 조회');
  await wait(()=>text().includes('거래소 제한 풀기'));
  click('거래소 제한 풀기');
  await wait(()=>text().includes('변경 취소'));
  assert(text().includes('조회 예정 · 모든 화폐 · 전체 기간 · 판매자 제한 없음'));
  click('변경 취소');
  await wait(()=>text().includes('조회 조건 · 모든 화폐 · 1시간'));
  assert.equal(document.querySelector('select[aria-label="골드 수수료"]').value,'2500');
  click('거래소 조건 초기화');
  await wait(()=>text().includes('변경 취소'));
  assert(text().includes('조회 예정 · 모든 화폐 · 전체 기간'));
  click('다시 조회');
  await wait(()=>!text().includes('변경 취소'));
  assert(!text().includes('조회 예정'));
  const prices=calls.filter(c=>c[0]==='price_check_quote');
  assert.deepEqual(prices[2],prices[0]);
});

test('zero selected filters do not prompt the player to remove more options',async t=>{
  const {click,wait}=await openWeapon(t);
  const has=s=>document.querySelector('#modal').textContent.includes(s);
  assert(has('옵션을 줄여'));
  click('전체 해제');
  await wait(()=>has('조건이 변경'));
  click('다시 조회');
  await wait(()=>has('선택한 리그와 아이템 종류'));
  assert(!has('옵션을 줄여'));
});

test('empty listings without a total allow manual relaxation without a second request', async t => {
  const {calls} = await openWeapon(t, {quote:()=>({rows:[],matches:null})});
  const modal = document.querySelector('#modal').textContent;
  assert(modal.includes('옵션 기준 낮추기') && modal.includes('타락 구분 없이 조회'));
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,1);
});

test('an expired capture from changed criteria takes priority over the old retry timer', async t => {
  let attempt = 0;
  const {click,wait} = await openWeapon(t, {quote:()=> ++attempt === 1
    ? {error:'거래소 조회 제한',retryAfter:30} : {error:'만료',captureExpired:true}});
  const text = () => document.querySelector('#modal').textContent;
  click('전체 해제');
  await wait(()=>text().includes('조건이 변경'));
  click('다시 조회');
  await wait(()=>text().includes('아이템을 다시 선택'));
  assert(!text().includes('거래소 조회 제한'));
});

test('a server-side expired capture cannot restore a quote from the previous game', async t => {
  let attempt = 0;
  const {click,wait,calls} = await openWeapon(t, {
    quote:()=> ++attempt === 1 ? sampleQuote(3) : {error:'시세 조회가 만료됐습니다. 게임에서 아이템을 다시 선택해 주세요.', captureExpired:true},
  });
  const content = () => document.querySelector('#modal').textContent;
  click('전체 해제');
  await wait(()=>content().includes('조건이 변경'));
  click('다시 조회');
  await wait(()=>content().includes('아이템을 다시 선택'));
  assert(!content().includes('이전 결과') && !content().includes('다시 조회'));
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,2);
});

test('sub-millisecond server timestamps are fresh within the same client tick', async t => {
  let now = 1900000000123;
  t.mock.method(Date,'now',()=>now);
  const {calls, wait} = await openWeapon(t, {
    quote:()=>({...sampleQuote(9),checkedAt:(now+.75)/1000}),
  });
  const content=()=>document.querySelector('#modal').textContent;
  assert(content().includes('중앙값 9'));
  const count=calls.length;
  now+=180001;
  window.dispatchEvent(new window.Event('focus'));
  await wait(()=>content().includes('가격 유효 시간이 지났습니다'));
  assert.equal(calls.length,count);
});

test('reopening the panel follows an existing league request without a duplicate fetch', async t => {
  let finish;
  const {click, wait, calls, events, reopen} = await mountOverlay(t, {
    leagues: () => new Promise(resolve=>{ finish=resolve; }),
  });
  click('한글 시세 조회');
  await wait(()=>events.size && document.querySelector('select'));
  click('리그 목록');
  await wait(()=>finish);
  reopen();
  await wait(()=>document.querySelector('#panel select'));
  assert(document.querySelector('#panel').textContent.includes('불러오는 중'));
  finish({market:'global',choices:[{data:'Season Two',label:'Season Two'}]});
  await wait(()=>document.body.textContent.includes('Season Two'));
  assert.equal(calls.filter(c=>c[0]==='price_check_leagues').length,1);
  assert.equal(document.querySelector('select[aria-label="거래 리그"]').value,'Old League');
});

test('restoring a quote keeps the retry deadline for the blocked criteria', async t => {
  let now = 1900000000000, requests = 0;
  t.mock.method(Date, 'now', () => now);
  const {change, click, wait} = await openWeapon(t, {
    quote:()=>++requests === 2 ? {error:'조회 간격 제한',retryAfter:6} : sampleQuote(requests),
  });
  const has = text => document.querySelector('#modal').textContent.includes(text);
  const retry = () => [...document.querySelectorAll('#modal button')].find(b=>b.textContent==='다시 조회');
  change('옵션·장비 수치 최소 기준','90');
  await wait(()=>has('조건이 변경'));
  click('다시 조회');
  await wait(()=>has('조회 간격 제한'));
  assert(retry().disabled);
  click('이전 결과');
  await wait(()=>has('중앙값 1'));
  change('옵션·장비 수치 최소 기준','90');
  await wait(()=>has('≥ 72'));
  assert(retry().disabled);
  assert(has('조회 간격 제한'));
  click('다시 조회');
  assert.equal(requests,2);
  now+=6000;
  window.dispatchEvent(new window.Event('focus'));
  await wait(()=>!retry().disabled);
  click('다시 조회');
  await wait(()=>has('중앙값 3'));
  assert.equal(requests,3);
});

test('paired three decimal rolls preserve half steps in filters and comparison',async t=>{
  const item={...weapon,selected:[0],mods:[
    {id:'explicit.stat_709508406',label:'화염 피해 1.234~2.345 추가',minimum:1.432,roll:1.7895,step:.001}
  ]};
  const {wait,click,calls}=await openWeapon(t,{item,percent:'100',quote:()=>sampleQuote(3)});
  const text=()=>document.querySelector('#modal').textContent;
  assert(text().includes('≥ 1.7895'));
  document.querySelector('button[aria-label="화염 피해 1.234~2.345 추가 최소값 낮추기"]').click();
  await wait(()=>text().includes('≥ 1.7885'));
  click('다시 조회');
  await wait(()=>text().includes('직전 조건과 비교'));
  assert.deepEqual(calls.at(-1).at(-1),[1.7885]);
  click('직전 조건과 비교');
  await wait(()=>text().includes('≥ 1.7895'));
});

test('expired quota snapshots disappear on resume without a new request',async t=>{
  let callsReady=false, now=1900000000000;
  t.mock.method(Date,'now',()=>now);
  const {wait,calls,click}=await openWeapon(t,{
    capture:serial=>({serial,market:'global',item:weapon,expiresAt:now/1000+300}),
    quote:()=>({...sampleQuote(4),rateLimit:{remaining:0,seconds:300,
      retryAt:now/1000+(callsReady ? 361 : 30)}}),
  });
  const has=s=>document.querySelector('#modal').textContent.includes(s);
  assert(has('재검색 예상'));
  now+=31000;
  window.dispatchEvent(new window.Event('focus'));
  await wait(()=>!has('재검색 예상'));
  assert(has('중앙값 4'));
  assert.equal(calls.filter(c=>c[0]==='price_check_quote').length,1);
  callsReady=true;
  click('다시 조회');
  await wait(()=>has('아이템을 다시 선택'));
});

test('same seller rows are not reported as unreadable listings',async t=>{
  let count=0;
  const {click,wait}=await openWeapon(t,{quote:()=>({...sampleQuote(3),collapsed:2,excluded:2+count++})});
  const has=s=>document.querySelector('#modal').textContent.includes(s);
  assert(has('같은 판매자의 추가 매물 2건') && !has('확인하지 못한'));
  click('다시 조회');
  await wait(()=>has('확인하지 못한 1건'));
  assert(has('같은 판매자의 추가 매물 2건'));
});

test('thousandth thresholds keep precision through percentage, gamepad and RPC',async t=>{
  const item={...weapon,selected:[0,1],mods:[
    {id:'equipment.aps',label:'초당 공격 횟수 1.155',roll:1.155,step:.001,minimum:.924},
    {id:'explicit.stat_3325883026',label:'1초마다 생명력 0.005 재생',roll:.005,step:.001,minimum:.004}
  ]};
  const {wait,click,calls}=await openWeapon(t,{item,percent:'90'});
  assert.deepEqual(calls.at(-1).at(-1),[1.04,.005]);
  document.querySelector('button[aria-label="1초마다 생명력 0.005 재생 최소값 낮추기"]').click();
  await wait(()=>document.body.textContent.includes('≥ 0.004'));
  click('다시 조회');
  await wait(()=>calls.filter(c=>c[0]==='price_check_quote').length===2);
  assert.deepEqual(calls.at(-1).at(-1),[1.04,.004]);
});

test('fractional presets round ties to the nearest hundredth consistently before submitting filters', async t => {
  const item = {...weapon, mods:[
    {id:'equipment.aps',label:'초당 공격 횟수 1.15',minimum:.92,roll:1.15,step:.01},
    {id:'explicit.stat_3325883026',label:'1초마다 생명력 1.14 재생',minimum:.91,roll:1.14,step:.01},
    {id:'equipment.ar',label:'방어도 37',minimum:29,roll:37},
  ], selected:[0,1,2]};
  const {calls, change, click, wait} = await openWeapon(t, {item,percent:'90'});
  assert.deepEqual(calls.at(-1).at(-1), [1.04,1.03,33]);
  change('옵션·장비 수치 최소 기준','75');
  await wait(()=>document.body.textContent.includes('조건이 변경'));
  click('다시 조회');
  await wait(()=>document.body.textContent.includes('가격이 표시된 매물이 없습니다'));
  assert.deepEqual(calls.at(-1).at(-1), [.86,.86,27]);
});

test('a refused league cannot be searched or restored again in the same window', async t => {
  for (const [auto, wait] of [['1', 61], ['0', 61], ['1', 0], ['0', 0]]) {
    let hits = 0;
    const h = await openWeapon(t, {storage:{'poe.pricecheck.leagueAuto':auto},
      quote:()=>++hits < 3 ? sampleQuote(hits * 111) : {error:'없는 리그입니다.',leagueMissing:true,...(wait && {retryAfter:wait})}});
    const has = text => document.querySelector('#modal').textContent.includes(text);
    const button = text => [...document.querySelectorAll('#modal button')].find(b=>b.textContent.includes(text));
    const message = auto === '1' ? '이전 시즌이' : '없는 리그입니다';
    h.change('옵션·장비 수치 최소 기준','90');
    await h.wait(()=>has('조건이 변경'));
    h.click('다시 조회');
    await h.wait(()=>has('중앙값 222') && has('직전 조건과 비교'));
    h.click('전체 해제');
    await h.wait(()=>has('조건이 변경'));
    h.click('다시 조회');
    await h.wait(()=>has(message));
    const blocked = () => {
      assert(has(message));
      if (wait) assert.match(document.querySelector('#modal').textContent, /요청 당시 대기 .* 이후 창을 닫고 아이템을 다시 선택하세요/);
      assert(!has('이전 결과') && !has('직전 조건과 비교') && !has('중앙값'));
      assert(button('다시 조회').disabled);
    };
    blocked();
    // Editing the filters must not hide the refusal or unlock another search.
    h.click('처음 조건');
    await h.wait(()=>button('변경 취소'));
    blocked();
    h.click('변경 취소');
    await h.wait(()=>!button('변경 취소'));
    blocked();
    assert.equal(hits, 3);
  }
});

test('a refused league keeps its notice across an estimate and hides older offers', async t => {
  for (const wait of [61, 0]) {
    let official = 0;
    const h = await mountOverlay(t, {
      item:{label:'빙하 룬',baseLabel:'빙하 룬',rarity:'Currency',selected:[],mods:[],stack:1},
      quote:(_id,_l,_s,_m,estimate)=>estimate ? {exchange:{checkedAt:Date.now()/1000,currency:'카오스 오브',amount:3,total:3}}
        : ++official === 1 ? sampleQuote(999) : {error:'없는 리그입니다.',leagueMissing:true,...(wait && {retryAfter:wait})}});
    const has = text => document.querySelector('#modal').textContent.includes(text);
    h.click('한글 시세 조회');
    await h.wait(()=>h.events.size);
    h.fire('L5');
    await h.wait(()=>has('중앙값 999'));
    h.click('다시 조회');
    await h.wait(()=>has('없는 리그입니다'));
    h.click('poe.ninja 환산');
    await h.wait(()=>has('추정가'));
    h.click('공식 매물 보기');
    await h.wait(()=>has('없는 리그입니다'));
    assert(!has('999') && !has('이전 결과'));
    assert.equal(official, 2);
  }
});

test('another unique candidate cannot repeat a search of a refused league', async t => {
  const h = await mountOverlay(t, {
    item:{label:'황금 반지',baseLabel:'황금 반지',rarity:'Unique',selected:[],mods:[],uniqueChoices:[{label:'가'},{label:'나'}]},
    quote:()=>({error:'없는 리그입니다.',leagueMissing:true})});
  const button = text => [...document.querySelectorAll('#modal button')].find(b=>b.textContent.includes(text));
  h.click('한글 시세 조회');
  await h.wait(()=>h.events.size);
  h.fire('L5');
  await h.wait(()=>button('가'));
  button('가').click();
  await h.wait(()=>document.querySelector('#modal').textContent.includes('없는 리그입니다'));
  assert(button('다른 후보 선택').disabled);
});

test('the settings panel follows the list that replaced an ended season', async t => {
  let ended = false;
  const h = await mountOverlay(t, {item:weapon, storage:{'poe.pricecheck.league':'Old','poe.pricecheck.leagueAuto':'1'},
    leagues:()=>({market:'global',choices:[ended ? 'New' : 'Old','Standard'].map(data=>({data,label:data}))}),
    quote:(_serial, league)=>league === 'Old' ? (ended = true, {error:'old',leagueMissing:true}) : {rows:[],matches:0}});
  const list = () => document.querySelector('select[aria-label="거래 리그"]');
  const options = () => [...list().options].map(o=>o.textContent);
  h.click('한글 시세 조회');
  await h.wait(()=>h.events.size && list());
  h.click('리그 목록');
  await h.wait(()=>options().join() === 'Old,Standard');
  h.fire('L5');
  await h.wait(()=>document.querySelector('#modal').textContent.includes('이전 시즌'));
  assert(!list().parentElement.textContent.includes('글로벌 거래소 · 갱신'));
  h.click('닫기');
  await h.wait(()=>!h.side);
  h.fire('L5');
  await h.wait(()=>h.calls.filter(c=>c[0]==='price_check_quote').length === 2);
  await h.wait(()=>list().value === 'New');
  assert.deepEqual(options(), ['New','Standard']);
});

test('a late season list cannot replace a cancelled or newer panel list', async t => {
  for (const cancel of [true, false]) {
    const finish = [];
    const h = await mountOverlay(t, {item:weapon, storage:{'poe.pricecheck.league':''},
      leagues:()=>new Promise(resolve=>finish.push(name=>resolve({market:'global',choices:[name,'Standard'].map(data=>({data,label:data}))})))});
    const text = () => document.querySelector('select[aria-label="거래 리그"]').textContent;
    h.click('한글 시세 조회');
    await h.wait(()=>h.events.size && document.querySelector('select'));
    h.fire('L5');
    await h.wait(()=>finish.length === 1);
    if (cancel) h.fire('L5');
    else {
      h.click('리그 목록');
      await h.wait(()=>finish.length === 2);
      finish[1]('Panel');
      await h.wait(()=>text().includes('Panel'));
    }
    finish[0]('Late');
    await new Promise(resolve=>setTimeout(resolve,30));
    if (cancel) assert(!text().includes('Late'));
    else {
      // The panel, the saved choice, the search and the notice must all name one league.
      await h.wait(()=>h.calls.at(-1)[0] === 'price_check_quote');
      assert.equal(h.calls.at(-1)[2], 'Panel');
      assert.equal(window.localStorage.getItem('poe.pricecheck.league'), 'Panel');
      assert(!text().includes('Late') && !text().includes('목록에 없음'));
      assert(h.calls.filter(c=>c[0]==='toast').every(c=>c[1].includes('Panel')));
    }
  }
});

const leagueNames = (...ids) => ({market:'global',choices:ids.map(data=>({data,label:data}))});
async function openLeagues(t, options) {
  const h = await mountOverlay(t, {item:weapon, quote:()=>({rows:[],matches:0}), ...options});
  h.click('한글 시세 조회');
  await h.wait(()=>h.events.size && document.querySelector('select'));
  const select = () => document.querySelector('select[aria-label="거래 리그"]');
  return Object.assign(h, {
    select, labels:()=>[...select().options].map(o=>o.textContent),
    quotes:()=>h.calls.filter(c=>c[0]==='price_check_quote').map(c=>c[2]),
    toasts:()=>h.calls.filter(c=>c[0]==='toast').map(c=>c[1]),
    saved:name=>window.localStorage.getItem('poe.pricecheck.' + name),
    settle:()=>new Promise(resolve=>setTimeout(resolve,30)),
    modalText:()=>document.querySelector('#modal').textContent,
  });
}

const detachedWindows = [() => undefined, () => null, () => ({}), () => ({MenuStore:null}), () => { throw Error('detached'); }];
test('a missing focused window holds back the copy until it is known again', async t => {
  const h = await openLeagues(t);
  const store = window.SteamUIStore, known = store.GetFocusedWindowInstance;
  for (const detached of detachedWindows) for (const open of [true, false]) {
    store.GetFocusedWindowInstance = detached;
    h.side = open;
    h.fire('L5');
    await h.settle();
    assert.equal(h.presses, 0);
    assert.equal(h.side, open);
    assert(!h.modalText());
  }
  // The press that was held back does not delay the next one.
  store.GetFocusedWindowInstance = known;
  h.events.get('price_check_button')('L5');
  await h.wait(() => h.modalText());
  assert.equal(h.presses, 1);
  h.click('닫기');
  await h.wait(() => !h.modalText() && !h.side);
});

test('a focused window lost while copying opens nothing and the next press works', async t => {
  for (const detached of detachedWindows) {
    let finish;
    const h = await openLeagues(t, {capture:serial => new Promise(resolve => {
      finish = () => resolve({serial, item:weapon, market:'global'});
    })});
    const store = window.SteamUIStore, known = store.GetFocusedWindowInstance;
    h.fire('L5');
    await h.wait(() => finish);
    store.GetFocusedWindowInstance = detached;
    finish();
    await h.settle();
    assert(!h.modalText() && !h.side);
    assert.equal(h.quotes().length, 0);
    store.GetFocusedWindowInstance = known;
    finish = undefined;
    h.fire('L5');
    await h.wait(() => finish);
    finish();
    await h.wait(() => h.modalText());
    // A menu that cannot be identified on closing may be another one. Leave it alone.
    store.GetFocusedWindowInstance = detached;
    h.click('닫기');
    await h.wait(() => !h.modalText());
    assert.equal(h.side, true);
  }
});

test('a client that cannot report the focused window still opens and closes', async t => {
  const h = await openLeagues(t);
  delete window.SteamUIStore.GetFocusedWindowInstance;
  h.fire('L5');
  await h.wait(() => h.modalText());
  h.click('닫기');
  await h.wait(() => !h.modalText());
  assert.equal(h.presses, 1);
});

const later = ms => new Promise(resolve => setTimeout(resolve, ms));
async function openPrice(t, steam) {
  const h = await openLeagues(t, {steam});
  h.fire('L5');
  await h.wait(() => h.modalText());
  assert.equal(h.presses, 1);
  assert.deepEqual([steam.open, steam.focus, steam.closes], [0, false, 0]);
  return h;
}
test('closing returns to the game although Steam restores the menu later', async t => {
  const close = {
    button: h => h.click('닫기'), L5: h => h.fire('L5'), Escape: (h, steam) => steam.escape(),
  };
  for (const [name, run] of Object.entries(close)) for (const delay of [0, 50, 110, 200, undefined])
    await t.test(`${name}, restored after ${delay} ms`, async t => {
      const steam = {delay, property: delay === 50};
      const h = await openPrice(t, steam);
      run(h, steam);
      if (delay === undefined) steam.focus = true;
      await h.wait(() => !h.modalText());
      await later(380);
      assert.deepEqual([steam.open, steam.closes], [0, delay === undefined ? 0 : 1]);
      h.fire('L5');
      await h.wait(() => h.modalText());
      assert.equal(h.presses, 2);
    });
});

test('closing leaves every menu alone that the user may have opened', async t => {
  const main = steam => Object.assign(steam, {focus:true, open:1});
  const own = steam => Object.assign(steam, {focus:true, open:2, tab:999});
  for (const [name, user, when = 20] of [
    ['main menu with 999 still remembered', main],
    ['another quick access tab', steam => Object.assign(steam, {focus:true, open:2, tab:5})],
    ['another window', steam => Object.assign(steam, {focus:true, open:2, other:{}})],
    ['the Decky tab after the time limit', own, 420],
  ]) await t.test(name, async t => {
    const steam = {};
    const h = await openPrice(t, steam);
    h.click('닫기');
    await later(when);
    user(steam);
    await later(120);
    assert(steam.open);
    // Having seen the user act, do not resume when the menu looks like ours again.
    delete steam.other;
    own(steam);
    await later(300);
    assert.deepEqual([steam.open, steam.closes], [2, 0]);
  });
  await t.test('the Decky tab reopened after the restored menu was closed', async t => {
    const steam = {delay:110};
    const h = await openPrice(t, steam);
    h.click('닫기');
    await h.wait(() => steam.closes);
    own(steam);
    await later(300);
    assert.deepEqual([steam.open, steam.closes], [2, 1]);
  });
  await t.test('a check that Steam delayed too long', async t => {
    const steam = {};
    const h = await openPrice(t, steam);
    h.click('닫기');
    h.advance(401);
    own(steam);
    await later(300);
    assert.deepEqual([steam.open, steam.closes], [2, 0]);
  });
  for (const unowned of ['unknown menu state', 'menu already opening']) await t.test(unowned, async t => {
    const steam = {delay:110, unknown:unowned === 'unknown menu state'};
    const h = await openLeagues(t, {steam});
    if (!steam.unknown) { steam.open = 2; steam.store.IsAnySideMenuVisible = () => !h.modalText() && steam.closes < 0; }
    h.fire('L5');
    await h.wait(() => h.modalText());
    steam.store.IsAnySideMenuVisible = () => steam.open !== 0;
    h.click('닫기');
    await later(380);
    assert.deepEqual([steam.open, steam.closes], [2, 0]);
  });
});

// Esc tests. The document of the price window starts without the keyboard focus, as measured.
async function pressL5(h, steam) {
  h.fire('L5');
  await h.wait(() => h.modalText() || steam.waiting());
  if (!h.modalText()) steam.frame();
  await h.wait(() => h.modalText());
  await later(20);
}
async function openEsc(t, doc = {}, options = {}) {
  const steam = {delay:110, doc};
  const h = await openLeagues(t, {steam, ...options});
  await pressL5(h, steam);
  const button = [...document.querySelectorAll('#modal button')].at(-1);
  button.focus();
  return {h, steam, button};
}
const uniqueItem = {label:'반지', baseLabel:'반지', rarity:'Unique', selected:[], mods:[], corrupted:false,
  uniqueChoices:[{label:'후보 A'},{label:'후보 B'}]};
test('Esc reaches a price window without the keyboard focus if Steam answers the request', async t => {
  const views = {
    listings: {}, 'unique candidates': {capture:serial => ({serial, market:'global', item:uniqueItem})},
    expired: {capture:serial => ({serial, market:'global', item:weapon, expiresAt:Date.now()/1000-1})},
  };
  for (const [name, options] of Object.entries(views)) await t.test(name, async t => {
    const {h, steam, button} = await openEsc(t, {answers:true}, options);
    steam.key();
    assert.equal(steam.heard, 0);
    steam.frame();
    assert.equal(steam.asked, 1);
    assert.equal(document.activeElement, button, 'the selected button stays selected');
    steam.key();
    await h.wait(() => !h.modalText());
    await later(200);
    assert.deepEqual([steam.heard, steam.open, steam.closes], [1, 0, 1]);
    assert.equal(h.presses, 1);
    steam.frame();
    await pressL5(h, steam);
    assert.equal(h.presses, 2);
    assert.equal(steam.asked, 1);
  });
});
test('a Decky tab that is still hiding is given one more look', async t => {
  for (const hidden of [true, false]) await t.test(hidden ? 'hidden in time' : 'still shown', async t => {
    const {steam} = await openEsc(t, {opened() { this.open = 2; }});
    steam.frame();
    assert.equal(steam.asked, 0);
    if (hidden) steam.open = 0;
    await later(190);
    assert.equal(steam.asked, hidden ? 1 : 0);
    Object.assign(steam, {open:0, active:false});
    steam.frame();
    await later(190);
    assert.equal(steam.asked, hidden ? 1 : 0, 'no further looks');
  });
});
test('the price window never takes the focus from anything else', async t => {
  const other = (focused, view = {}) => ({...view, document:{hasFocus: () => focused}});
  const field = parent => { const input = parent.appendChild(document.createElement('input')); input.focus(); };
  const cases = {
    'already focused': s => { s.active = true; },
    'hidden document': s => { s.hidden = true; },
    'another window instance': s => Object.assign(s, {focus:true, other:{}}),
    'main menu': s => { s.open = 1; },
    'another quick access tab': s => Object.assign(s, {open:2, tab:5}),
    'another tab chosen while the menu hides': s => { s.tab = 5; },
    'another focused Steam window': () => { window.SteamUIStore.WindowStore = {SteamUIWindows:[{BrowserWindow:other(true)}]}; },
    'unreadable Steam window': () => { window.SteamUIStore.WindowStore = {SteamUIWindows:[{BrowserWindow:{}}]}; },
    'a field outside the window': () => field(document.body),
    'a dialog on top': () => field(document.body.appendChild(document.createElement('section'))),
    'detached store': () => { window.SteamUIStore.GetFocusedWindowInstance = () => { throw Error('detached'); }; },
    'a late frame': (s, h) => h.advance(401),
  };
  for (const [name, change] of Object.entries(cases)) await t.test(name, async t => {
    const {h, steam} = await openEsc(t);
    change(steam, h);
    const active = document.activeElement;
    steam.frame();
    await later(190);
    assert.equal(steam.asked, 0);
    assert.equal(document.activeElement, active);
    // Nothing is tried again when the obstacle goes away.
    Object.assign(steam, {open:0, tab:999, hidden:false, active:false, other:undefined});
    steam.frame();
    await later(190);
    assert.equal(steam.asked, 0);
  });
  for (const [name, doc] of Object.entries({'unknown window':{view:undefined}, 'window of another document':{view:other(false)},
    'window of another document that draws':{view:other(false, {requestAnimationFrame: fn => setTimeout(fn), cancelAnimationFrame: clearTimeout})}}))
    await t.test(name, async t => {
      const {steam} = await openEsc(t, doc);
      steam.frame();
      await later(190);
      assert.equal(steam.asked, 0);
    });
  await t.test('an idle Steam window does not count', async t => {
    const {steam} = await openEsc(t);
    window.SteamUIStore.WindowStore = {SteamUIWindows:[{BrowserWindow:window}, {BrowserWindow:other(false)}, {}]};
    steam.frame();
    assert.equal(steam.asked, 1);
  });
});
test('a focus request that Steam ignores is not repeated and L5 still closes', async t => {
  const {h, steam} = await openEsc(t, {answers:false});
  steam.frame();
  steam.frame();
  await later(190);
  steam.key();
  assert.deepEqual([steam.asked, steam.heard], [1, 0]);
  h.fire('L5');
  await h.wait(() => !h.modalText());
  await later(200);
  assert.deepEqual([steam.open, steam.closes], [0, 1]);
});
test('closing, reopening and stopping cancel a pending focus request', async t => {
  const ends = {
    L5: h => h.fire('L5'), button: h => h.click('닫기'), host: (h, steam) => steam.escape(),
    'game stopped': h => h.running({unAppID:h.id, bRunning:false}),
    'plugin stopped': h => h.stop(), 'switched off': h => h.click('한글 시세 조회'),
  };
  for (const [name, end] of Object.entries(ends)) for (const waiting of ['frame', 'second look'])
    await t.test(name + ' before the ' + waiting, async t => {
      const {h, steam} = await openEsc(t);
      const kept = [...steam.frames];
      if (waiting === 'second look') { steam.open = 2; steam.frame(); steam.open = 0; }
      end(h, steam);
      // Even a callback that Steam delivers after its cancellation does nothing.
      for (const fn of kept) fn?.(0);
      await later(190);
      assert.equal(steam.asked, 0);
    });
  await t.test('a later window asks only for itself', async t => {
    const {h, steam} = await openEsc(t);
    const kept = [...steam.frames];
    h.fire('L5');
    await h.wait(() => !h.modalText() && steam.focus);
    await later(100);
    await pressL5(h, steam);
    for (const fn of kept) fn?.(0);
    assert.equal(steam.asked, 0);
    steam.frame();
    assert.equal(steam.asked, 1);
  });
  await t.test('choosing a candidate does not ask again', async t => {
    const {h, steam} = await openEsc(t, {}, {capture:serial => ({serial, market:'global', item:uniqueItem})});
    steam.frame();
    steam.active = false;
    h.click('후보 A');
    await h.wait(() => h.modalText().includes('다른 후보 선택'));
    steam.frame();
    await later(190);
    assert.equal(steam.asked, 1);
  });
});
test('repeated Esc and an old close callback close one window only', async t => {
  const {h, steam} = await openEsc(t, {answers:true});
  steam.frame();
  const old = steam.own;
  steam.key();
  old();
  steam.key();
  await h.wait(() => !h.modalText());
  await later(200);
  assert.deepEqual([steam.open, steam.closes], [0, 1]);
  await pressL5(h, steam);
  old();
  await later(30);
  assert(h.modalText());
});
// The price window opens one frame after the Decky tab.
async function openTab(t, doc = {}, options = {}) {
  const steam = {delay:110, doc};
  const h = await openLeagues(t, {steam, ...options});
  h.fire('L5');
  await h.wait(() => steam.waiting());
  assert.deepEqual([steam.open, steam.shown, h.modalText()], [2, 0, '']);
  return {h, steam};
}
test('the first Esc closes each window if opening both at once is what loses the focus', async t => {
  const views = {listings: {}, 'unique candidates': {capture:serial => ({serial, market:'global', item:uniqueItem})}};
  for (const [name, options] of Object.entries(views)) await t.test(name, async t => {
    const {h, steam} = await openEsc(t, {race:true}, options);
    for (let i = 1; i <= 3; i++) {
      [...document.querySelectorAll('#modal button')].at(-1).focus();
      steam.key();
      assert.equal(steam.heard, i, 'the first key arrives');
      await h.wait(() => !h.modalText());
      await later(200);
      assert.deepEqual([steam.open, steam.closes, steam.shown], [0, i, i]);
      await pressL5(h, steam);
    }
    assert.equal(steam.asked, 0);
  });
});
test('if the focus is lost anyway, Esc stays unheard but L5 and the button recover', async t => {
  const close = {L5: h => h.fire('L5'), button: h => h.click('닫기')};
  for (const [name, run] of Object.entries(close)) await t.test(name, async t => {
    const {h, steam} = await openEsc(t);
    steam.frame();
    await later(190);
    steam.key();
    assert.deepEqual([steam.asked, steam.heard, !!h.modalText()], [1, 0, true]);
    run(h);
    await h.wait(() => !h.modalText());
    await later(200);
    assert.deepEqual([steam.open, steam.closes], [0, 1]);
    await pressL5(h, steam);
    assert.deepEqual([h.presses, steam.shown], [2, 2]);
  });
});
test('a frame that never comes delays the price window only briefly', async t => {
  const {h, steam} = await openTab(t);
  const kept = [...steam.frames];
  await h.wait(() => h.modalText());
  for (const fn of kept) fn?.(0);
  await later(150);
  assert.deepEqual([steam.shown, h.presses], [1, 1]);
  h.click('닫기');
  await later(200);
  assert.deepEqual([steam.open, steam.closes], [0, 1]);
});
test('ending the lookup before the price window opens closes only the tab opened for it', async t => {
  const ends = {
    L5: h => h.fire('L5'), 'game stopped': h => h.running({unAppID:h.id, bRunning:false}),
    'plugin stopped': h => h.stop(), 'switched off': h => h.click('한글 시세 조회'),
  };
  for (const [name, end] of Object.entries(ends)) await t.test(name, async t => {
    const {h, steam} = await openTab(t);
    const kept = [...steam.frames];
    end(h);
    assert(!steam.waiting());
    for (const fn of kept) fn?.(0);
    await later(150);
    assert.deepEqual([steam.open, steam.closes, steam.shown, h.modalText()], [0, 1, 0, '']);
    if (name !== 'L5') return;
    // The cancelled wait must not release the next lookup or its tab.
    await pressL5(h, steam);
    h.click('닫기');
    await later(200);
    assert.deepEqual([steam.open, steam.closes, steam.shown], [0, 2, 1]);
  });
});
test('a user who acts before the price window opens keeps the menu and gets no window', async t => {
  const acts = {
    'closed the menu': {open:0}, 'chose another tab': {tab:5}, 'opened the main menu': {open:1},
    'closed it on another tab': {open:0, tab:5}, 'went to another window': {other:{}},
  };
  for (const [name, change] of Object.entries(acts)) await t.test(name, async t => {
    const {h, steam} = await openTab(t);
    Object.assign(steam, change);
    const open = steam.open;
    steam.frame();
    await later(380);
    assert.deepEqual([steam.open, steam.closes, steam.shown, steam.asked], [open, 0, 0, 0]);
    Object.assign(steam, {open:0, tab:999, other:undefined});
    await pressL5(h, steam);
    assert.equal(steam.shown, 1);
  });
});
test('a tab that Steam has yet to report does not stop the price window', async t => {
  const steam = {delay:110, doc:{late:true, tab:5}};
  const h = await openLeagues(t, {steam});
  await pressL5(h, steam);
  assert.equal(steam.shown, 1);
});
test('a menu that the user closed and reopened before the price window stays open', async t => {
  const {steam} = await openTab(t);
  steam.open = 0;
  steam.frame();
  await later(30);
  steam.open = 2;
  await later(380);
  assert.deepEqual([steam.open, steam.closes, steam.shown], [2, 0, 0]);
});
test('a lookup cancelled before Steam reports the tab opens nothing', async t => {
  const steam = {delay:110, doc:{late:true, tab:5}};
  const h = await openLeagues(t, {steam});
  h.fire('L5');
  await h.wait(() => steam.waiting());
  h.fire('L5');
  await later(150);
  assert.deepEqual([steam.shown, h.modalText()], [0, '']);
});
test('a late frame of a cancelled lookup leaves the next wait alone', async t => {
  const {h, steam} = await openTab(t);
  const kept = [...steam.frames];
  h.fire('L5');
  await later(30);
  h.fire('L5');
  await h.wait(() => steam.waiting());
  for (const fn of kept) fn?.(0);
  h.fire('L5');
  await later(150);
  assert.deepEqual([steam.open, steam.closes, steam.shown], [0, 2, 0]);
});
test('a client without a readable tab still opens the price window', async t => {
  const steam = {delay:110, doc:{}};
  const h = await openLeagues(t, {steam});
  delete steam.store.GetQuickAccessTab;
  await pressL5(h, steam);
  assert.equal(steam.shown, 1);
});
test('a price window that fails after the wait closes its tab and the next press works', async t => {
  const {h, steam} = await openTab(t, {fails:true});
  steam.frame();
  await h.wait(() => h.toasts().length);
  assert.deepEqual([steam.open, steam.closes, h.modalText()], [0, 1, '']);
  steam.fails = false;
  await pressL5(h, steam);
  assert.equal(steam.shown, 1);
});

test('a new lookup, the game stopping or the plugin stopping ends the wait for the menu', async t => {
  const cancel = {
    'new lookup': async h => { h.hold = true; h.fire('L5'); await h.wait(() => h.presses === 2); },
    'game stopped': h => h.running({unAppID:h.id, bRunning:false}),
    'plugin stopped': h => h.stop(),
    'switched off': h => h.click('한글 시세 조회'),
  };
  for (const [name, run] of Object.entries(cancel)) for (const closed of [true, false])
    if (closed || name !== 'new lookup') await t.test(name + (closed ? ' after closing' : ' with the window open'), async t => {
      const steam = {};
      let hold = false;
      const h = await openLeagues(t, {steam, capture:serial => hold ? new Promise(() => {}) : {serial, item:weapon, market:'global'}});
      Object.defineProperty(h, 'hold', {set: value => { hold = value; }});
      h.fire('L5');
      await h.wait(() => h.modalText());
      if (closed) { h.click('닫기'); steam.focus = true; }
      await run(h);
      await h.wait(() => !h.modalText());
      Object.assign(steam, {focus:true, open:2, tab:999});
      await later(380);
      assert.deepEqual([steam.open, steam.closes], [2, 0]);
    });
});

test('the quality assumption is explained only beside the values it affects', async t => {
  const note = '플러그인이 퀄리티 20%로 환산해 비교합니다';
  const count = text => text.split(note).length - 1;
  for (const [id, label, affected] of [['ar','방어도',true], ['ev','회피',true], ['es','에너지 보호막',true],
    ['ward','룬 수호',true], ['spirit','정신력',true], ['block','막기 확률',false], ['dps','총 DPS',false]]) {
    const item = {label:'시험', baseLabel:'강철 판금 갑옷', rarity:'Rare', selected:[], mods:[
      {id:'equipment.' + id, label:label + ' 1,200', minimum:960, roll:1200},
      {id:'explicit.stat_3299347043', label:'생명력 최대치 +80', minimum:64, roll:80}]};
    const row = {currency:'카오스 오브', amount:1, details:{['equipment.' + id]:label + ' 800', 'explicit.stat_3299347043':'생명력 최대치 +70'}};
    const h = await openLeagues(t, {storage:{'poe.pricecheck.league':'Standard'}, item,
      quote:() => ({rows:[row], groups:[{currency:'카오스 오브', count:1, low:1, median:1}], matches:1, checkedAt:Date.now() / 1000})});
    h.fire('L5');
    await h.wait(() => h.modalText().includes('매물 상세 비교'));
    h.click('매물 상세 비교');
    await h.wait(() => h.modalText().includes(label + ' 800'));
    assert.equal(count(h.modalText()), 0);
    h.click(label + ' 1,200');
    await h.settle();
    // Changing a condition hides the earlier listings until the next search.
    assert.equal(count(h.modalText()), affected ? 1 : 0);
    h.click('다시 조회');
    await h.wait(() => h.quotes().length === 2 && h.modalText().includes('매물 상세 비교'));
    h.click('매물 상세 비교');
    await h.wait(() => h.modalText().includes(label + ' 800'));
    assert.equal(count(h.modalText()), affected ? 2 : 0);
    if (affected) assert(h.modalText().includes('거래소의 공식 계산 방식은 확인되지 않았습니다'));
    h.click(label + ' 1,200');
    await h.settle();
    assert.equal(count(h.modalText()), 0);
    h.stop();
  }
});

test('an automatic season waits for a panel request that is still running', async t => {
  for (const panel of [{error:'busy'}, leagueNames('Panel','Standard')]) {
    const finish = [];
    const h = await openLeagues(t, {storage:{'poe.pricecheck.league':''}, leagues:()=>new Promise(resolve=>finish.push(resolve))});
    h.click('리그 목록');
    await h.wait(()=>finish.length === 1);
    finish[0](leagueNames('Old','Standard'));
    await h.wait(()=>h.labels().includes('Old'));
    h.fire('L5');
    await h.wait(()=>finish.length === 2);
    h.click('리그 목록');
    await h.wait(()=>finish.length === 3);
    finish[1](leagueNames('New','Standard'));
    await h.wait(()=>h.toasts().length);
    assert.match(h.toasts()[0], /불러오는 중.*조회하지 않았습니다/);
    finish[2](panel);
    await h.settle();
    assert.deepEqual([h.quotes(), h.saved('league'), h.select().value], [[], '', '']);
    assert(!h.select().textContent.includes('목록에 없음'));
    h.fire('L5');
    await h.wait(()=>finish.length === 4);
    finish[3](leagueNames('New','Standard'));
    await h.wait(()=>h.quotes().length);
    assert.deepEqual([h.quotes(), h.saved('league')], [['New'], 'New']);
    assert.deepEqual(h.labels(), ['New','Standard']);
  }
});

test('a season request made after the panel request wins unless it fails', async t => {
  for (const [own, expected] of [[leagueNames('Own','Standard'),'Own'], [{error:'busy'},'Panel']]) {
    const finish = [];
    const h = await openLeagues(t, {storage:{'poe.pricecheck.league':''}, leagues:()=>new Promise(resolve=>finish.push(resolve))});
    h.click('리그 목록');
    await h.wait(()=>finish.length === 1);
    h.fire('L5');
    await h.wait(()=>finish.length === 2);
    finish[0](leagueNames('Panel','Standard'));
    await h.wait(()=>h.labels().includes('Panel'));
    finish[1](own);
    await h.wait(()=>h.quotes().length);
    assert.deepEqual([h.quotes(), h.saved('league'), h.select().value], [[expected], expected, expected]);
    assert(!h.select().textContent.includes('목록에 없음'));
  }
});

test('a refused season is not picked again while its market still lists it', async t => {
  for (const next of [['New'], []]) {
    let market = 'global';
    const h = await openLeagues(t, {storage:{'poe.pricecheck.league':'Old','poe.pricecheck.leagueAuto':'1'},
      capture:serial=>({serial, market, item:weapon}),
      leagues:()=>({...leagueNames('Old',...next,'Standard'), market}),
      quote:(_serial, league)=>league === 'Old' && market === 'global'
        ? {error:'unknown',leagueMissing:true,retryAfter:61} : {rows:[],matches:0}});
    h.fire('L5');
    await h.wait(()=>h.modalText().includes('이전 시즌'));
    h.click('닫기');
    await h.wait(()=>!h.side);
    h.fire('L5');
    if (next.length) {
      await h.wait(()=>h.quotes().length === 2);
      assert.deepEqual(h.quotes(), ['Old','New']);
      continue;
    }
    await h.wait(()=>h.toasts().length);
    await h.settle();
    assert.match(h.toasts()[0], /직접 선택/);
    assert.deepEqual([h.quotes(), h.saved('league')], [['Old'], '']);
    // The other market was not refused.
    market = 'kakao';
    h.fire('L5');
    await h.wait(()=>h.quotes().length === 2);
    assert.deepEqual(h.quotes(), ['Old','Old']);
  }
});

test('a hand-picked league is searched even after a refusal', async t => {
  let refuse = true;
  const h = await openLeagues(t, {storage:{'poe.pricecheck.league':'Old','poe.pricecheck.leagueAuto':'1'},
    leagues:()=>leagueNames('Old','Standard'),
    quote:()=>refuse ? {error:'unknown',leagueMissing:true} : {rows:[],matches:0}});
  h.fire('L5');
  await h.wait(()=>h.modalText().includes('이전 시즌'));
  h.click('닫기');
  await h.wait(()=>!h.side);
  refuse = false;
  h.click('리그 목록');
  await h.wait(()=>h.labels().includes('Old'));
  h.change('거래 리그','Old');
  await h.wait(()=>h.select().value === 'Old');
  h.fire('L5');
  await h.wait(()=>h.quotes().length === 2);
  assert.deepEqual([h.quotes(), h.saved('leagueAuto')], [['Old','Old'], '0']);
});

test('a new panel list reviews only an automatic choice from the same market', async t => {
  for (const [auto, market, reply, expected] of [
    ['1','',leagueNames('New','Standard'),'New'], ['1','global',leagueNames('New','Standard'),'New'],
    ['1','global',leagueNames('Standard'),''], ['1','global',leagueNames('Newer','Old','Standard'),'Old'],
    ['1','kakao',leagueNames('New','Standard'),'Old'], ['0','',leagueNames('New','Standard'),'Old'],
    ['1','global',{error:'offline'},'Old'],
  ]) {
    const h = await openLeagues(t, {leagues:()=>reply, storage:{'poe.pricecheck.league':'Old',
      'poe.pricecheck.leagueAuto':auto,'poe.pricecheck.leagueMarket':market}});
    h.click('리그 목록');
    await h.wait(()=>h.calls.some(c=>c[0] === 'price_check_leagues'));
    await h.settle();
    assert.deepEqual([h.select().value, h.saved('league')], [expected, expected], JSON.stringify([auto,market,reply]));
    if (!expected) continue;
    h.fire('L5');
    await h.wait(()=>h.quotes().length);
    assert.deepEqual(h.quotes(), [expected]);
  }
});

test('a refused automatic season is cleared from the panel, storage and next session', async t => {
  const quote = () => ({error:'unknown',leagueMissing:true,retryAfter:61});
  const leagues = () => ({error:'limited',retryAfter:60});
  const legacy = {'poe.exiledeck.league':'Old League'};
  let h = await openLeagues(t, {storage:{...legacy,'poe.pricecheck.leagueAuto':'1'}, quote, leagues});
  assert.equal(h.select().value, 'Old League');
  h.fire('L5');
  await h.wait(()=>h.modalText().includes('이전 시즌'));
  await h.wait(()=>h.select().value === '');
  assert(!h.select().textContent.includes('Old League'));
  assert.deepEqual([h.saved('league'), h.saved('leagueAuto')], ['', '1']);
  h.click('닫기');
  await h.wait(()=>!h.side);
  h.fire('L5');
  await h.wait(()=>h.toasts().length);
  h.reopen();
  await h.wait(()=>h.select()?.value === '');
  assert.deepEqual(h.quotes(), ['Old League']);
  // A new session reads the same storage. No season must still not mean Standard.
  for (const reply of [leagues, ()=>leagueNames('Standard')]) {
    h = await openLeagues(t, {storage:{...legacy,'poe.pricecheck.league':'','poe.pricecheck.leagueAuto':'1'}, quote, leagues:reply});
    assert.equal(h.select().value, '');
    h.fire('L5');
    await h.wait(()=>h.toasts().length);
    await h.settle();
    assert.deepEqual(h.quotes(), []);
  }
});

test('a refusal that arrives after closing only releases the same automatic choice', async t => {
  for (const change of ['none', 'manual', 'market']) {
    let finish;
    const h = await openLeagues(t, {storage:{'poe.pricecheck.league':'Old','poe.pricecheck.leagueAuto':'1','poe.pricecheck.leagueMarket':'global'},
      leagues:mode=>({...leagueNames('New','Standard'), market:mode === 'auto' ? 'global' : mode}),
      quote:(_serial, league)=>league === 'Old' && !finish ? new Promise(resolve=>{ finish = resolve; }) : {rows:[],matches:0}});
    h.fire('L5');
    await h.wait(()=>finish);
    h.click('닫기');
    await h.wait(()=>!h.side);
    if (change === 'manual') h.change('거래 리그','Standard');
    if (change === 'market') h.change('거래소','kakao');
    await h.settle();
    finish({error:'unknown',leagueMissing:true,retryAfter:61});
    await h.settle();
    const expected = {none:'', manual:'Standard', market:'Old'}[change];
    assert.deepEqual([h.saved('league'), h.select().value], [expected, expected], change);
    assert(!h.modalText());
    if (change === 'market') continue;
    h.fire('L5');
    await h.wait(()=>h.quotes().length === 2);
    assert.deepEqual(h.quotes(), ['Old', change === 'none' ? 'New' : 'Standard']);
  }
});

test('asking prices keep every digit that identifies the number', async t => {
  for (const [amount, shown] of [[123456789012345.5,'123,456,789,012,345.5'], [12345678901234.56,'12,345,678,901,234.56'],
    [9007199254740991,'9,007,199,254,740,991'], [0.1,'0.1'], [0.15,'0.15'], [0.0125,'0.0125'], [1.005,'1.005'], [1000,'1,000']]) {
    await openWeapon(t,{quote:()=>sampleQuote(amount)});
    const text = document.querySelector('#modal').textContent;
    assert(text.includes(`최저 ${shown}　중앙값 ${shown}`), text);
    assert(text.includes(shown + ' 카오스 오브'), text);
  }
});

test('a full stack is estimated whenever it differs from the held amount', async t => {
  const exchange = (amount, stack, alternatives, fullTotal) => ({exchange:{currency:'엑잘티드 오브',amount,fullTotal,
    total:Number((amount * stack).toPrecision(15)),checkedAt:Date.now()/1000,alternatives}});
  const estimate = async (stack, maxStack, amount, {unit, alternatives, fullTotal} = {}) => {
    const {click, wait, events, fire} = await mountOverlay(t, {storage:unit ? {'poe.pricecheck.unit':unit} : {},
      item:{label:'상위 철 룬',baseLabel:'상위 철 룬',rarity:'Currency',selected:[],mods:[],stack,maxStack},
      quote:(_id,_l,_s,_m,estimated)=>estimated ? exchange(amount, stack, alternatives, fullTotal) : {rows:[],matches:0}});
    click('한글 시세 조회');
    await wait(()=>events.size);
    fire('L5');
    await wait(()=>document.querySelector('#modal').textContent.includes('오프라인 포함 조회'));
    click('poe.ninja 환산');
    await wait(()=>document.querySelector('#modal').textContent.includes('poe.ninja 추정가'));
    return document.querySelector('#modal [aria-live]').textContent;
  };
  // Expected values are exact decimal products rounded half up to five digits.
  for (const [stack, max, amount, total, full] of [
    [61,5,1.0005,'61.031','5.0025'], [3,13,1.0005,'3.0015','13.007'], [13,20,1.0005,'13.007','20.01'],
    [3,13,1.00049,'3.0015','13.006'], [3,13,1.00051,'3.0015','13.007'],
    // 30 times this repeating unit price is exactly 13.0055.
    [1,30,1.30055/3,'0.43352','13.006']]) {
    const box = await estimate(stack, max, amount);
    assert(box.startsWith(total + ' 엑잘티드 오브'), box);
    assert(box.includes(`최대 중첩 ${max}개 추정가 · ${full} 엑잘티드 오브`), box);
    assert(!box.includes('최대 중첩 ' + stack + '개 합계'), box);
  }
  // An exact total from the backend wins. 15 digits would turn 12.344499999999994 into a tie.
  for (const [fullTotal, full] of [[12.344499999999994,'12.344'], [12.3445,'12.345'], [12.344500000000006,'12.345'], [undefined,'12.345']]) {
    const box = await estimate(1, 10, 1.2344499999999994, {fullTotal});
    assert(box.includes(`최대 중첩 10개 추정가 · ${full} 엑잘티드 오브`), box);
    const other = await estimate(1, 10, 2, {unit:'chaos', fullTotal:20,
      alternatives:[{currency:'카오스 오브',amount:1.2344499999999994,total:1.2344499999999994,fullTotal}]});
    assert(other.includes(`최대 중첩 10개 추정가 · ${full} 카오스 오브`), other);
  }
  const equal = await estimate(5, 5, 1.0005);
  assert(equal.includes('최대 중첩 5개 합계') && !equal.includes('개 추정가'), equal);
  assert(!(await estimate(61, undefined, 1.0005)).includes('최대 중첩'));
  const chaos = await estimate(61, 5, 2, {unit:'chaos', alternatives:[{currency:'카오스 오브',amount:1.0005,total:61.0305}]});
  assert(chaos.startsWith('61.031 카오스 오브') && chaos.includes('최대 중첩 5개 추정가 · 5.0025 카오스 오브'), chaos);
});

test('official offers keep their price and stock when the held amount exceeds one stack', async t => {
  const {click, wait, events, fire} = await mountOverlay(t, {
    item:{label:'신성한 오브',baseLabel:'신성한 오브',rarity:'Currency',selected:[],mods:[],stack:61,maxStack:5},
    quote:()=>({...sampleQuote(1.25),rows:[{currency:'카오스 오브',amount:1.25,stock:47}]})});
  click('한글 시세 조회');
  await wait(()=>events.size);
  fire('L5');
  await wait(()=>document.querySelector('#modal').textContent.includes('등록 수량 47개'));
  const text = document.querySelector('#modal').textContent;
  assert(text.includes('최저 1.25　중앙값 1.25') && !text.includes('최대 중첩'), text);
});

test('a median that a number cannot hold is shown from its decimal text', async t => {
  const low = 9007199254740990, exact = '9,007,199,254,740,990.5';
  const {click, wait, change} = await openWeapon(t, {quote:(_s,_l,_i,minimums)=>({
    checkedAt:Date.now()/1000-2,
    rows:[low, low, low + 1].map(amount=>({currency:'카오스 오브',amount})),
    groups:[minimums[0] === 64
      ? {currency:'카오스 오브',low,count:3,median:low,distinctCount:2,distinctMedian:low,distinctMedianText:exact}
      : {currency:'카오스 오브',low,count:2,median:low,medianText:exact}]})});
  const text = () => document.querySelector('#modal').textContent;
  assert(text().includes('중앙값 9,007,199,254,740,990최저가'), text());
  assert(text().includes('묶으면 2건 · 중앙값 ' + exact), text());
  change('옵션·장비 수치 최소 기준','90');
  await wait(()=>text().includes('조건이 변경'));
  click('다시 조회');
  await wait(()=>text().includes('　중앙값 ' + exact));
  click('직전 조건과 비교');
  await wait(()=>document.querySelector('#modal table'));
  assert.deepEqual([...document.querySelectorAll('#modal table tbody:first-of-type td')].map(c=>c.textContent),
    ['9,007,199,254,740,990 · 3건', exact + ' · 2건', exact + ' · 2건', exact + ' · 2건']);
});

const autoLeague = {'poe.pricecheck.league':'Old','poe.pricecheck.leagueAuto':'1','poe.pricecheck.leagueMarket':'global'};
const refusedOld = {error:'unknown',leagueMissing:true,retryAfter:61};

test('a refusal that outlives its session cannot clear the league of the next one', async t => {
  for (const next of ['stop', 'restart', 'rebind', 'reload']) {
    let finish, h = await openLeagues(t, {storage:autoLeague, quote:()=>new Promise(resolve=>{ finish = resolve; })});
    h.fire('L5');
    await h.wait(()=>finish);
    if (next === 'rebind') h.change('단축키','R5');
    else h.stop();
    if (next === 'restart') t.after(h.exports.startOverlay(async()=>h.id));
    if (next === 'reload') h = await openLeagues(t, {storage:{...autoLeague,'poe.pricecheck.league':'New','poe.pricecheck.leagueAuto':'0'}});
    await h.settle();
    finish(refusedOld);
    await h.settle();
    const expected = next === 'reload' ? 'New' : 'Old';
    assert.deepEqual([h.saved('league'), h.select().value], [expected, expected], next);
  }
});

test('a refusal from a closed window does not undo the result of a newer window', async t => {
  let finish;
  const h = await openLeagues(t, {storage:autoLeague,
    quote:serial=>serial === 1 ? new Promise(resolve=>{ finish = resolve; }) : sampleQuote(99)});
  h.fire('L5');
  await h.wait(()=>finish);
  h.click('닫기');
  await h.wait(()=>!h.side);
  h.fire('L5');
  await h.wait(()=>h.modalText().includes('중앙값 99'));
  finish(refusedOld);
  await h.settle();
  assert(h.modalText().includes('중앙값 99'));
  assert.deepEqual([h.saved('league'), h.select().value], ['Old', 'Old']);
});

test('a busy capture between windows does not hide the refusal of the closed one', async t => {
  let finish;
  const h = await openLeagues(t, {storage:autoLeague, capture:serial=>serial === 1 ? {serial, market:'global', item:weapon} : {error:'시세 조회 중입니다.'},
    quote:()=>new Promise(resolve=>{ finish = resolve; })});
  h.fire('L5');
  await h.wait(()=>finish);
  h.click('닫기');
  await h.wait(()=>!h.side);
  h.fire('L5');
  await h.wait(()=>h.toasts().length);
  finish(refusedOld);
  await h.settle();
  assert.deepEqual([h.saved('league'), h.select().value], ['', '']);
});

test('a reply without the data of its source is an error and keeps the earlier price', async t => {
  const exchange = {exchange:{currency:'카오스 오브',amount:3,total:3,checkedAt:Date.now()/1000}};
  const offline = '오프라인 포함 조회';
  const open = async quote => {
    const h = await mountOverlay(t, {quote, item:{label:'빙하 룬',baseLabel:'빙하 룬',rarity:'Currency',selected:[],mods:[],stack:1}});
    const text = () => document.querySelector('#modal').textContent;
    h.click('한글 시세 조회');
    await h.wait(()=>h.events.size);
    h.fire('L5');
    return {...h, text};
  };
  for (const bad of [{}, [], null, 'text', {matches:0}, {rows:{}}, exchange]) {
    let reply = bad;
    const h = await open(()=>reply);
    await h.wait(()=>h.text().includes('시세 응답을 읽을 수 없습니다'));
    assert(!h.text().includes(offline) && !h.text().includes('공식 매물을 찾지 못했습니다'), h.text());
    reply = sampleQuote(7);
    h.click('다시 조회');
    await h.wait(()=>h.text().includes('중앙값 7'));
    reply = bad;
    h.click('다시 조회');
    await h.wait(()=>h.text().includes('시세 응답을 읽을 수 없습니다'));
    h.click('이전 결과');
    await h.wait(()=>h.text().includes('중앙값 7'));
  }
  const empty = await open(()=>({rows:[]}));
  await empty.wait(()=>empty.text().includes(offline));
  assert(!empty.text().includes('읽을 수 없습니다'));
  for (const bad of [{}, [], {rows:[]}, sampleQuote(5), {exchange:{}}, {exchange:{currency:'카오스 오브',amount:3}}]) {
    const h = await open((_id,_l,_s,_m,estimate)=>estimate ? bad : sampleQuote(7));
    await h.wait(()=>h.text().includes('중앙값 7'));
    h.click('poe.ninja 환산');
    await h.wait(()=>h.text().includes('시세 응답을 읽을 수 없습니다'));
    assert(!h.text().includes('중앙값') && !h.text().includes('추정가'), h.text());
    h.click('공식 매물 보기');
    await h.wait(()=>h.text().includes('중앙값 7'));
  }
});

test('a failed capture leaves a menu that the user opened meanwhile', async t => {
  let fail;
  const h = await openLeagues(t, {capture:()=>new Promise((_, reject)=>{ fail = reject; })});
  h.fire('L5');
  await h.wait(()=>fail);
  h.side = true;
  fail(Error('disconnected'));
  await h.wait(()=>h.toasts().length);
  assert.match(h.toasts()[0], /조회창을 열 수 없습니다/);
  assert.equal(h.side, true);
});

test('a window that cannot open still closes the menu opened for it', async t => {
  // The item is unreadable only while the window is being prepared.
  const h = await openLeagues(t, {capture:serial=>({serial, market:'global', item:{label:'시험',baseLabel:'황금 반지',rarity:'Unique',
    selected:[], get mods() { if (h.side) throw Error('broken'); return []; }}})});
  h.fire('L5');
  await h.wait(()=>h.toasts().length);
  assert.match(h.toasts()[0], /조회창을 열 수 없습니다/);
  assert.equal(h.side, false);
});

test('an unreadable foreground app during a stop event releases the controller', async t => {
  const h = await openLeagues(t, {});
  const binds = () => h.calls.filter(c=>c[0]==='price_check_bind').map(c=>c[1]);
  h.fire('L5');
  await h.wait(()=>h.modalText());
  // The game is known to be in front, so an event without an app changes nothing.
  h.running({unAppID:0,bRunning:false});
  assert(h.events.size === 1 && h.modalText());
  Object.defineProperty(window.SteamUIStore, 'MainRunningAppID', {configurable:true, get() { throw Error('detached'); }});
  h.running({unAppID:0,bRunning:false});
  await h.wait(()=>!h.modalText());
  assert.equal(h.events.size, 0);
  h.running({unAppID:h.id|0,bRunning:false});
  h.running({unAppID:h.id|0,bRunning:true});
  h.running({unAppID:h.id|0,bRunning:true});
  await h.settle();
  assert.equal(h.events.size, 1);
  assert.deepEqual(binds(), ['L5','','L5']);
});

test('a refusal from before a game restart cannot clear the saved league', async t => {
  const finish = [];
  const h = await openLeagues(t, {storage:autoLeague, quote:()=>new Promise(resolve=>finish.push(resolve))});
  const game = on => h.running({unAppID:h.id|0,bRunning:on});
  h.fire('L5');
  await h.wait(()=>finish.length === 1);
  // App 0 says nothing about a game that is still in front.
  h.running({unAppID:0,bRunning:false});
  assert(h.events.size === 1 && h.modalText());
  game(false);
  await h.wait(()=>!h.modalText());
  assert.equal(h.events.size, 0);
  game(true);
  await h.wait(()=>h.events.size);
  finish[0](refusedOld);
  await h.settle();
  assert.deepEqual([h.saved('league'), h.select().value, h.toasts()], ['Old', 'Old', []]);
  h.fire('L5');
  await h.wait(()=>finish.length === 2);
  finish[1](sampleQuote(99));
  await h.wait(()=>h.modalText().includes('중앙값 99'));
  // The new session still reports its own refusal after its window closed.
  h.click('다시 조회');
  await h.wait(()=>finish.length === 3);
  h.click('닫기');
  await h.wait(()=>!h.side);
  finish[2](refusedOld);
  await h.settle();
  assert.deepEqual([h.saved('league'), h.select().value], ['', '']);
});

test('a league list requested before a game restart is dropped only for the automatic market', async t => {
  for (const market of ['auto', 'global']) {
    const finish = [];
    const h = await openLeagues(t, {storage:{...autoLeague,'poe.pricecheck.market':market}, leagues:()=>new Promise(resolve=>finish.push(resolve))});
    const loading = () => document.querySelector('#panel').textContent.includes('불러오는 중');
    h.click('리그 목록');
    await h.wait(()=>finish.length === 1);
    finish[0](leagueNames('Old','Standard'));
    await h.wait(()=>!loading());
    h.click('리그 목록');
    await h.wait(()=>finish.length === 2 && loading());
    h.running({unAppID:h.id|0,bRunning:false});
    h.running({unAppID:h.id|0,bRunning:true});
    await h.settle();
    assert.equal(loading(), market === 'global');
    assert.deepEqual(h.labels(), ['Old','Standard']);
    finish[1](leagueNames('Season','Standard'));
    await h.settle();
    // A list of a fixed market does not depend on the running game.
    const expected = market === 'auto' ? 'Old' : 'Season';
    assert.deepEqual([h.saved('league'), h.select().value, h.toasts().length], [expected, expected, market === 'auto' ? 0 : 1]);
    if (market === 'global') continue;
    h.click('리그 목록');
    await h.wait(()=>finish.length === 3);
    finish[2](leagueNames('Season','Standard'));
    await h.wait(()=>h.saved('league') === 'Season');
  }
});

test('a damaged field inside a reply is an error that can be retried', async t => {
  const row = {currency:'카오스 오브',amount:7}, good = sampleQuote(7), group = good.groups[0];
  const value = {currency:'카오스 오브',amount:3,total:3};
  const open = async quote => {
    const h = await mountOverlay(t, {quote, item:{label:'빙하 룬',baseLabel:'빙하 룬',rarity:'Currency',selected:[],mods:[],stack:1}});
    h.click('한글 시세 조회');
    await h.wait(()=>h.events.size);
    h.fire('L5');
    return {...h, text:()=>document.querySelector('#modal').textContent};
  };
  const unreadable = '시세 응답을 읽을 수 없습니다';
  const rows = [null, 1, 'x', [], {}, {...row,amount:-99}, {...row,amount:0}, {...row,amount:NaN}, {...row,amount:Infinity},
    {...row,amount:'7'}, {...row,currency:''}, {...row,currency:{}}, {...row,fee:'1'}, {...row,stock:{}}, {...row,indexed:'now'},
    {...row,details:{a:{}}}, {...row,details:'x'}];
  const groups = [null, {...group,low:-1}, {...group,median:null}, {...group,count:'1'}, {...group,currency:1},
    {...group,medianText:{}}, {...group,distinctMedian:'4'}, {...group,sellerCount:{}}];
  const bad = [...rows.map(r=>({...good,rows:[row,r]})), ...groups.map(g=>({...good,groups:[g]})),
    {...good,groups:{}}, {...good,recent:{}}, {...good,recent:{rows:[null]}}, {...good,recent:{rows:[],groups:[null]}},
    {...good,leagueLabel:{}}, {...good,checkedAt:'now'}, {...good,matches:'1'}, {...good,rateLimit:{remaining:{}}},
    {error:{message:'x'}}, {error:true,leagueMissing:true}];
  let reply = bad[0];
  let h = await open(()=>reply);
  for (const [i, next] of bad.entries()) {
    await h.wait(()=>h.text().includes(unreadable));
    assert(!h.text().includes('중앙값') && !h.text().includes('오프라인 포함 조회'), i + h.text());
    reply = good;
    h.click('다시 조회');
    await h.wait(()=>h.text().includes('중앙값 7'));
    if (i + 1 === bad.length) break;
    reply = bad[i + 1];
    h.click('다시 조회');
  }
  const estimates = [{...value,total:-3}, {...value,amount:0}, {...value,checkedAt:'now'}, {...value,alternatives:{}},
    {...value,alternatives:[null]}, {...value,alternatives:[{...value,total:'3'}]}].map(exchange=>({exchange}));
  h = await open((_id,_l,_s,_m,estimate)=>estimate ? reply : good);
  await h.wait(()=>h.text().includes('중앙값 7'));
  reply = estimates[0];
  h.click('poe.ninja 환산');
  for (const next of [...estimates.slice(1), {exchange:{...value,alternatives:[{...value,currency:'신성한 오브'}]}}]) {
    await h.wait(()=>h.text().includes(unreadable));
    reply = next;
    h.click('다시 조회');
    await h.wait(()=>!h.text().includes('조회하고 있습니다'));
  }
  await h.wait(()=>h.text().includes('3 카오스 오브1개 합계') && h.text().includes('3 신성한 오브'));
  // Every optional field may be missing, null or complete.
  for (const fine of [{rows:[row]}, {...good,matches:null,groups:undefined}, {...good,recent:{rows:[]}},
    {...good,leagueLabel:'시즌',excluded:1,collapsed:1,rateLimit:{remaining:1,seconds:10},
      rows:[{...row,fee:0,stock:47,indexed:1e9+.5,details:{a:'생명력'},corrupted:false}]}]) {
    h = await open(()=>fine);
    await h.wait(()=>h.text().includes('7 카오스 오브'));
  }
});

const clockStart = 1900000000000;
function setClock(t) {
  let now = clockStart;
  t.mock.method(Date, 'now', () => now);
  return (seconds, event = 'focus') => {
    now = clockStart + seconds * 1000;
    (event === 'focus' ? window : document).dispatchEvent(new window.Event(event));
  };
}
const expiring = (item = weapon) => serial => ({serial, market:'global', item, expiresAt:Date.now()/1000+300});

test('an expired window stays closed to prices and searches when the clock is set back', async t => {
  for (const pending of [false, true]) {
    const at = setClock(t);
    const h = await openLeagues(t, {capture:expiring(), quote:serial=>pending && serial === 1 ? new Promise(()=>{}) : sampleQuote(777)});
    h.fire('L5');
    await h.wait(()=>h.quotes().length && h.modalText().includes(pending ? '조회하고 있습니다' : '중앙값 777'));
    for (const [seconds, event] of [[301,'focus'], [100,'focus'], [1,'visibilitychange'], [302,'focus'], [0,'visibilitychange']]) {
      at(seconds, event);
      await h.settle();
      assert(h.modalText().includes('시세 조회가 만료됐습니다') && !h.modalText().includes('777'), seconds + h.modalText());
      assert.equal(h.quotes().length, 1);
    }
    h.click('닫기');
    await h.wait(()=>!h.side);
    h.fire('L5');
    await h.wait(()=>h.modalText().includes('중앙값 777'));
    assert.equal(h.quotes().length, 2);
    t.mock.restoreAll();
  }
});

test('expired candidates cannot be chosen after the clock is set back', async t => {
  const at = setClock(t);
  const h = await openLeagues(t, {capture:expiring({...weapon,rarity:'Unique',uniqueChoices:[{label:'후보 하나'},{label:'후보 둘'}]})});
  h.fire('L5');
  await h.wait(()=>h.modalText().includes('후보 둘'));
  for (const seconds of [301, 100]) {
    at(seconds);
    await h.settle();
    assert(h.modalText().includes('만료됐습니다') && !h.modalText().includes('후보'), h.modalText());
  }
  assert.deepEqual(h.quotes(), []);
});

test('a price that expired before its window is not shown again when the clock is set back', async t => {
  const at = setClock(t);
  const h = await openLeagues(t, {capture:expiring(), quote:()=>sampleQuote(777)});
  h.fire('L5');
  await h.wait(()=>h.modalText().includes('중앙값 777'));
  for (const seconds of [200, 60]) {
    at(seconds);
    await h.settle();
    assert(h.modalText().includes('가격 유효 시간이 지났습니다') && !h.modalText().includes('777'), h.modalText());
  }
  assert.equal(h.quotes().length, 1);
  h.click('다시 조회');
  await h.wait(()=>h.modalText().includes('중앙값 777'));
});

test('a wait that arrives late ends when the server allows it', async t => {
  const again = () => [...document.querySelectorAll('#modal button')].find(b=>b.textContent === '다시 조회');
  const clockText = ms => new Date(ms).toLocaleTimeString('ko-KR',{hour12:false});
  for (const estimate of [false, true]) for (const [late, retryAt, left] of [
    [0, 62, 62], [10, 62, 52], [90, 62, 0],
    [90, undefined, 62],          // An earlier backend sends only the length.
    [0, 86400, 62], [0, null, 62], // A clock that was set back must not prolong the wait.
  ]) {
    const at = setClock(t);
    let finish;
    const h = await openLeagues(t, {capture:expiring({...weapon,rarity:'Currency',mods:[],selected:[],stack:1}),
      quote:(_id,_l,_s,_m,estimated)=>!!estimated === estimate ? new Promise(resolve=>{ finish = resolve; }) : {rows:[],matches:0}});
    h.fire('L5');
    if (estimate) {
      await h.wait(()=>h.modalText().includes('오프라인 포함 조회'));
      h.click('poe.ninja 환산');
    }
    await h.wait(()=>finish);
    const calls = h.quotes().length;
    at(late);
    finish({error:'한도',retryAfter:62,retryAt:retryAt && clockStart/1000+retryAt});
    await h.wait(()=>!h.modalText().includes('조회하고 있습니다'));
    const label = JSON.stringify([estimate, late, retryAt]) + h.modalText();
    assert.equal(again().disabled, left > 0, label);
    if (left) assert(h.modalText().includes(clockText(clockStart + (late + left) * 1000) + ' 이후'), label);
    at(late + left);
    await h.wait(()=>!again().disabled);
    assert(h.modalText().includes('대기 시간이 끝났습니다'), label);
    assert.equal(h.quotes().length, calls);
    t.mock.restoreAll();
  }
});

test('an unusable reply on the last request shows its wait at once', async t => {
  const again = () => [...document.querySelectorAll('#modal button')].find(b=>b.textContent === '다시 조회');
  const reason = '거래소 응답을 해석하지 못했습니다.';
  for (const wait of [3, 21601, 0]) {
    const at = setClock(t);
    let calls = 0;
    const failed = wait ? {error:reason + ' 조회 한도에도 도달했습니다.',retryAfter:wait,retryAt:clockStart/1000+wait}
      : {error:reason + ' 잠시 후 다시 시도해 주세요.'};
    const h = await openLeagues(t, {quote:()=>++calls === 1 ? failed : sampleQuote(9)});
    h.fire('L5');
    await h.wait(()=>h.modalText().includes(reason));
    assert.equal(again().disabled, wait > 0);
    if (wait) {
      const end = new Date(clockStart + wait * 1000).toLocaleTimeString('ko-KR',{hour12:false});
      assert(h.modalText().includes(end + ' 이후') && !h.modalText().includes('잠시 후'), h.modalText());
      again().click();
      await h.settle();
      assert.equal(h.quotes().length, 1);
      at(wait);
      await h.wait(()=>!again().disabled);
    }
    again().click();
    await h.wait(()=>h.modalText().includes('중앙값 9'));
    assert.equal(h.quotes().length, 2);
    t.mock.restoreAll();
  }
});

test('a late league list error tells only the wait that is left', async t => {
  for (const [late, text, resume] of [[0, '1분 2초 후', true], [10, '52초 후', true], [90, 'busy 다시 시도', false]]) {
    const at = setClock(t), finish = [];
    const h = await openLeagues(t, {storage:{'poe.pricecheck.league':''}, leagues:()=>new Promise(resolve=>finish.push(resolve))});
    const busy = {error:'busy',retryAfter:62,retryAt:clockStart/1000+62};
    h.click('리그 목록');
    h.fire('L5');
    await h.wait(()=>finish.length === 2);
    at(late);
    finish[0](busy);
    await h.wait(()=>h.toasts().length === 1);
    finish[1](busy);
    await h.wait(()=>h.toasts().length === 2);
    assert(h.toasts()[0].includes(text), h.toasts()[0]);
    assert.equal(h.toasts()[1].includes(' 이후 '), resume, h.toasts()[1]);
    if (resume) assert(h.toasts()[1].includes(new Date(clockStart + 62000).toLocaleTimeString('ko-KR',{hour12:false})));
    assert.deepEqual(h.quotes(), []);
    t.mock.restoreAll();
  }
});

test('a league that could not be saved leaves the whole earlier choice for the next session', async t => {
  const next = 'New Long Season Name';
  const names = ['league', 'leagueAuto', 'leagueMarket', 'leagueKo'];
  const kakao = (...ids) => ({market:'kakao',choices:ids.map(data=>({data,label:data === 'Standard' ? data : '한글 ' + data}))});
  for (const [market, list, space] of [['global',leagueNames,4], ['global',leagueNames,0], ['kakao',kakao,30], ['kakao',kakao,4], ['global',leagueNames,undefined]]) {
    const storage = {'poe.pricecheck.league':'Old','poe.pricecheck.leagueAuto':'1','poe.pricecheck.leagueMarket':market,'poe.pricecheck.market':market,
      ...(market === 'kakao' && {'poe.pricecheck.leagueKo':'Old\n한글 Old'})};
    let h = await openLeagues(t, {storage, leagues:()=>list('Old', next, 'Standard')});
    h.click('리그 목록');
    await h.wait(()=>h.labels().length === 3);
    const before = names.map(h.saved);
    const s = window.localStorage;
    const used = () => Object.entries(s).reduce((n, [k, v]) => n + k.length + v.length, 0);
    if (space != null) s.setItem('fill', 'a'.repeat(5000000 - used() - 4 - space));
    h.change('거래 리그', next);
    await h.settle();
    assert.equal(h.select().value, next);
    const failed = space != null;
    assert.equal(h.toasts().filter(text=>text.includes('이번 세션에만')).length, failed ? 1 : 0);
    assert.deepEqual(names.map(h.saved), failed ? before : [next, '0', '', null]);
    h.fire('L5');
    await h.wait(()=>h.quotes().length);
    assert.deepEqual(h.quotes(), [next]);
    // Start again with what was really stored and a list without the old season.
    const kept = Object.fromEntries(Object.entries(s).filter(([k])=>k !== 'fill' && !k.endsWith('enabled')));
    h.stop();
    h = await openLeagues(t, {storage:kept, leagues:()=>failed ? list(next, 'Standard') : list('Later', 'Standard')});
    h.click('리그 목록');
    await h.wait(()=>h.saved('league') === next);
    await h.settle();
    assert.equal(h.select().value, next);
    assert.equal(h.saved('leagueAuto'), failed ? '1' : '0');
  }
});

test('a choice works for the session when nothing can be stored', async t => {
  const h = await openLeagues(t, {storage:autoLeague, leagues:()=>leagueNames('Old','New','Standard')});
  h.click('리그 목록');
  await h.wait(()=>h.labels().includes('New'));
  const real = window.localStorage;
  Object.defineProperty(window, 'localStorage', {configurable:true, get() { throw Error('denied'); }});
  h.change('거래 리그', 'New');
  await h.settle();
  h.fire('L5');
  await h.wait(()=>h.quotes().length);
  assert.deepEqual(h.quotes(), ['New']);
  assert.equal(h.toasts().length, 1);
  assert.equal(real.getItem('poe.pricecheck.league'), 'Old');
});

test('a damaged capture is refused before a window opens and the next press works', async t => {
  const good = {serial:1, market:'global', item:{...weapon}};
  const broken = [
    null, {...good,serial:undefined}, {...good,serial:'1'}, {...good,market:'other'}, {...good,expiresAt:'soon'},
    ...[{mods:{}}, {mods:[null]}, {mods:[{...weapon.mods[0],roll:null}]}, {mods:[{...weapon.mods[0],minimum:0}]},
      {mods:[{...weapon.mods[0],minimum:weapon.mods[0].roll+1}]}, {mods:[{...weapon.mods[0],label:{}}]},
      {selected:undefined}, {selected:[99]}, {selected:[0,0]}, {selected:['0']}, {most:[-1]}, {mostFiltered:[[99]]},
      {unread:'text'}, {uniqueChoices:[{}]}, {uniqueChoices:[]}, {label:{}}, {rarity:'Currency'}]
      .map(change => ({...good,item:{...weapon,...change}})),
  ];
  const h = await openLeagues(t, {capture:serial=>serial <= broken.length ? broken[serial-1] : {...good,serial},
    quote:()=>({matches:0,rows:[]})});
  for (let i = 1; i <= broken.length; i++) {
    h.fire('L5');
    await h.wait(()=>h.toasts().length === i);
    assert.match(h.toasts().at(-1), /아이템 정보를 확인할 수 없습니다|아이템을 읽지 못했습니다/, JSON.stringify(broken[i-1]));
    assert(!h.modalText() && !h.side);
  }
  h.fire('L5');
  await h.wait(()=>h.modalText().includes(weapon.label));
  assert.equal(h.toasts().length, broken.length);
});

test('a damaged league list is an ordinary failure and can be loaded again', async t => {
  const lists = [{market:'global',choices:'Standard'}, {market:'global',choices:[{data:'A'}]}, {choices:[{data:'A',label:'A'}]},
    {market:'global',choices:[{data:'Season',label:'Season'},{data:'Standard',label:'Standard'}]}];
  const count = lists.length;
  const h = await openLeagues(t, {leagues:async()=>lists.shift()});
  const before = h.toasts().length;
  for (let i = 1; i < count; i++) {
    h.click('리그 목록');
    await h.wait(()=>h.toasts().length === before + i);
    assert.equal(h.toasts().at(-1), '리그 목록을 불러올 수 없습니다.');
  }
  h.click('리그 목록');
  await h.wait(()=>document.querySelector('#panel').textContent.includes('Season'));
});

test('the recommended options leave room for the listing filters in use', async t => {
  const item = {...weapon,selected:[],mostFiltered:[[0],[],[],[]]};
  const {calls, click, change, wait} = await openWeapon(t, {item});
  const has = text => document.querySelector('#modal').textContent.includes(text);
  assert(has('전체 선택'));
  click('거래소 검색 조건');
  await wait(()=>document.querySelector('select[aria-label="매물 가격 화폐"]'));
  change('매물 가격 화폐', 'chaos');
  await wait(()=>has('최대 1개 선택'));
  click('최대 1개 선택');
  await wait(()=>has('검색 조건 1개'));
  click('다시 조회');
  await wait(()=>calls.filter(c=>c[0]==='price_check_quote').length === 2);
  assert.deepEqual(calls.at(-1)[3], [0]);
});

test('options that were left out are counted even if only some are named', async t => {
  await openWeapon(t, {item:{...weapon,unread:['가','나'],unreadCount:28}});
  assert(document.querySelector('#modal').textContent.includes('검색에 넣지 못한 옵션 28개 · 가 / 나 외'));
});
