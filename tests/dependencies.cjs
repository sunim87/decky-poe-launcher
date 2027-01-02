const fs = require('node:fs');
const assert = require('node:assert/strict');
const { transformSync } = require('esbuild');
const mod = { exports: {} };
new Function('module', 'exports', transformSync(fs.readFileSync('src/dependencies.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code)(mod, mod.exports);
const { ensureDependencies } = mod.exports;
const proton = 3658110;
const sniper = 1628350;

function wizard(state, ...ids) {
  return { eInstallState: state, rgAppIDs: ids.map(nAppID => ({ nAppID })), errorDetail: 'disk full' };
}

function job(appid, paused = false) {
  return { appid, active: !paused, paused, completed: false, queue_index: 0 };
}

function fixture({
  installed = [],
  initial = wizard(0),
  initialDownloads = [],
  onRequest = (_, appid) => wizard(7, appid),
  onConfig = () => {},
  guard,
  onTick = () => {},
} = {}) {
  const calls = [];
  const messages = [];
  const state = { info: initial, downloads: initialDownloads, installed: new Set(installed), appid: 0, queuedAt: 0, tick: 0 };
  let notify;
  const steam = {
    URL: { ExecuteSteamURL: url => {
      const appid = Number(url.split('/').at(-1));
      calls.push(url);
      state.appid = appid;
      state.info = onRequest(state, appid);
    } },
    Installs: {
      GetInstallManagerInfo: async () => state.info,
      SetCreateShortcuts: (desktop, menu) => {
        assert.deepEqual([desktop, menu], [false, false]);
        onConfig(state);
      },
      ContinueInstall: () => {
        calls.push('continue');
        state.info = wizard(14, state.appid);
        state.downloads = [job(state.appid)];
        state.queuedAt = state.tick;
        notify(false, state.downloads);
      },
    },
    Downloads: { RegisterForDownloadItems: handler => {
      notify = handler;
      handler(false, state.downloads);
      return { unregister: () => calls.push('unsubscribe') };
    } },
  };
  const read = async () => ({ ok: true, dependencies: [
    { appid: proton, name: 'Proton', installed: state.installed.has(proton) },
    { appid: sniper, name: 'sniper', installed: state.installed.has(sniper) },
  ] });
  const wait = async () => {
    state.tick++;
    if (state.queuedAt && state.tick === state.queuedAt + 2) {
      state.installed.add(state.appid);
      state.downloads = [];
      state.queuedAt = 0;
    }
    onTick(state);
    notify(false, state.downloads);
  };
  return { run: () => ensureDependencies(steam, read, message => messages.push(message), {wait, now: () => state.tick * 1000, guard}), calls, messages, state };
}

(async () => {
  let f = fixture();
  await f.run();
  assert.deepEqual(f.calls, ['steam://install/3658110', 'continue', 'steam://install/1628350', 'continue', 'unsubscribe']);

  f = fixture({ installed: [proton] });
  await f.run();
  assert.deepEqual(f.calls, ['steam://install/1628350', 'continue', 'unsubscribe']);

  f = fixture({ installed: [sniper], onRequest: (_, id) => wizard(7, id, sniper) });
  await f.run();
  assert.deepEqual(f.calls, ['steam://install/3658110', 'continue', 'unsubscribe']);

  f = fixture({ installed: [proton, sniper] });
  await f.run();
  assert.deepEqual(f.calls, []);

  f = fixture({ installed: [sniper], onRequest: (_, id) => wizard(15, id) });
  await assert.rejects(f.run(), /disk full/);
  assert.equal(f.calls.at(-1), 'unsubscribe');

  f = fixture({ installed: [sniper], onRequest: (_, id) => wizard(16, id) });
  await assert.rejects(f.run(), /취소/);

  f = fixture({ initial: wizard(7, 999) });
  await assert.rejects(f.run(), /다른 Steam/);
  assert.deepEqual(f.calls, ['unsubscribe']);

  f = fixture({ onRequest: () => wizard(0) });
  await assert.rejects(f.run(), /다운로드가 시작되지 않았습니다/);
  assert.equal(f.state.tick, 30);

  f = fixture({ installed: [sniper], initial: wizard(14, proton), onRequest: () => wizard(14, proton) });
  await assert.rejects(f.run(), /다운로드가 시작되지 않았습니다/);

  f = fixture({
    initial: wizard(15, 999),
    onRequest: (state, id) => {
      state.downloads = [job(id)];
      return wizard(14, id, sniper);
    },
    onTick: state => {
      if (state.tick === 2) {
        state.installed.add(proton);
        state.downloads = [job(sniper)];
      }
      if (state.tick === 5) state.installed.add(sniper);
    },
  });
  await f.run();
  assert.deepEqual(f.calls, ['steam://install/3658110', 'unsubscribe']);

  f = fixture({
    installed: [sniper],
    initialDownloads: [job(proton, true)],
    onTick: state => { if (state.tick === 3) state.installed.add(proton); },
  });
  await f.run();
  assert.deepEqual(f.calls, ['unsubscribe']);
  assert(f.messages.some(message => message.includes('일시 정지')));

  f = fixture({
    installed: [sniper],
    onRequest: (_, id) => wizard(8, id),
    onTick: state => { if (state.tick === 40) state.info = { eInstallState: 7, currentAppID: proton }; },
  });
  await f.run();
  assert.deepEqual(f.calls, ['steam://install/3658110', 'continue', 'unsubscribe']);
  assert(f.messages.some(message => message.includes('확인이 필요합니다')));

  f = fixture({ onRequest: () => wizard(7, proton, 999) });
  await assert.rejects(f.run(), /다운로드가 시작되지 않았습니다/);
  assert.deepEqual(f.calls, ['steam://install/3658110', 'unsubscribe']);
  f = fixture({ onRequest: () => ({...wizard(7, proton), currentAppID:999}) });
  await assert.rejects(f.run(), /다운로드가 시작되지 않았습니다/);
  assert.deepEqual(f.calls, ['steam://install/3658110','unsubscribe']);

  // Steam may switch installation windows while SetCreateShortcuts is in flight.
  f = fixture({ installed: [sniper], onConfig: state => {state.info=wizard(7, 999)} });
  await assert.rejects(f.run(), /다른 Steam/);
  assert.deepEqual(f.calls, ['steam://install/3658110','unsubscribe']);

  f = fixture({ installed: [sniper], onConfig: state => {state.info=wizard(8, proton)} });
  await assert.rejects(f.run(), /대기 시간이 초과/);
  assert.deepEqual(f.calls, ['steam://install/3658110','unsubscribe']);
  // Steam can report completion long before the tool passes our file check.
  f = fixture({ installed: [proton], onRequest: (_, id) => wizard(14, id), onTick: s => {if(s.tick===40) s.installed.add(sniper)} });
  await f.run();
  assert.equal(f.state.tick, 40);
  assert.deepEqual(f.calls, ['steam://install/1628350','unsubscribe']);
  assert(f.messages.some(message => message.includes('설치 완료를 기다리는')));

  // An install that never appears still ends, well before the one-hour limit.
  f = fixture({ installed: [proton], onRequest: (_, id) => wizard(14, id) });
  await assert.rejects(f.run(), /다운로드가 시작되지 않았습니다/);
  assert.equal(f.state.tick, 301);
  assert.deepEqual(f.calls, ['steam://install/1628350','unsubscribe']);
  let loggedIn=true;
  f = fixture({ onConfig: () => {loggedIn=false}, guard: () => {if(!loggedIn) throw Error('계정 변경')} });
  await assert.rejects(f.run(), /계정 변경/);
  assert.deepEqual(f.calls, ['steam://install/3658110','unsubscribe']);
  console.log('19 dependency installation scenarios passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
