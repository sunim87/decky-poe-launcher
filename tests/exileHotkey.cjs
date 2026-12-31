const { strict: assert } = require('node:assert');
const { readFileSync } = require('node:fs');
const { transformSync } = require('esbuild');
const { test } = require('node:test');
const flush = () => new Promise(resolve => setImmediate(resolve));

function harness(native) {
  const data = { calls: [], events: new Set(), presses: 0, input: {}, removed: 0 };
  const api = {
    callable(name) {
      assert.equal(name, 'exiledeck_bind');
      return key => { data.calls.push(key); return native(key); };
    },
    addEventListener(name, fn) { assert.equal(name, 'exiledeck_button'); data.events.add(fn); },
    removeEventListener(name, fn) { assert.equal(name, 'exiledeck_button'); data.events.delete(fn); },
  };
  data.input.RegisterForControllerStateChanges = fn => {
    data.state = fn;
    return { unregister() { ++data.removed; } };
  };
  const source = readFileSync('src/exileHotkey.ts', 'utf8');
  const { code } = transformSync(source, { loader: 'ts', format: 'cjs' });
  const mod = { exports: {} };
  new Function('module', 'require', 'SteamClient', code)(mod, () => api, { Input: data.input });
  data.keys = mod.exports.HOTKEYS;
  data.bind = key => mod.exports.bindHotkey(key, () => ++data.presses);
  return data;
}

test('L5 by default, exactly one Decky subscription when enabled, none after disposal', async () => {
  const h = harness(async () => true);
  assert.equal(h.keys[0], 'L5');
  h.bind('invalid')();
  assert.equal(h.events.size, 0);
  const stop = h.bind('L5');
  await flush();
  assert.deepEqual(h.calls, ['L5']);
  assert.equal(h.state, undefined);
  const [button] = h.events;
  button('L4');
  button('L5');
  stop();
  stop();
  button('L5');
  await flush();
  assert.equal(h.events.size, 0);
  assert.equal(h.presses, 1);
  assert.deepEqual(h.calls, ['L5', '']);
});

test('rapid selection changes serialize RPCs and ignore stale replies', async () => {
  let finish;
  const h = harness(key => key === 'L5' ? new Promise(resolve => finish = resolve) : true);
  const stale = h.bind('L5');
  await flush();
  const stop = h.bind('R5');
  stale();
  assert.equal(h.events.size, 1);
  finish(false);
  await flush();
  assert.deepEqual(h.calls, ['L5', '', 'R5']);
  assert.equal(h.state, undefined);
  stop();
});

test('events from the old device cannot take over a queued rebind', async () => {
  let finish;
  const h = harness(key => key ? true : new Promise(resolve => finish = resolve));
  h.bind('L5');
  await flush();
  const stop = h.bind('L5');
  await flush();
  const [button] = h.events;
  button('L5');
  button('');
  finish(true);
  await flush();
  assert.equal(h.presses, 0);
  assert.equal(h.state, undefined);
  button('L5');
  assert.equal(h.presses, 1);
  stop();
  await flush();
  finish(true);
});

test('Steam fallback uses correct half, edge and pad-local chord for each binding', async () => {
  const h = harness(async () => false);
  const send = (pad, low, high = 0) => h.state([{ unControllerIndex: pad, ulButtons: low, ulUpperButtons: high }]);
  for (const [key, bit] of Object.entries({ L5: 15, R5: 16, L4: 41, R4: 42, L3: 22, R3: 26 })) {
    const stop = h.bind(key);
    await flush();
    const previous = h.presses;
    const low = bit < 32 ? 1 << bit : 0;
    const high = bit >= 32 ? 1 << (bit - 32) : 0;
    send(0, high, low);
    assert.equal(h.presses, previous);
    send(0, low, high);
    send(0, low, high);
    send(0, 0);
    send(0, low, high);
    stop();
    send(1, low, high);
    assert.equal(h.presses, previous + 2);
  }
  assert.equal(h.removed, 6);
  const stop = h.bind('L3+R3');
  await flush();
  send(0, 1 << 22);
  send(1, 1 << 26);
  assert.equal(h.presses, 12);
  send(0, (1 << 22) | (1 << 26));
  assert.equal(h.presses, 13);
  stop();
});

test('controller disconnect switches to Steam messages without a second trigger', async () => {
  const h = harness(async () => true);
  delete h.input.RegisterForControllerStateChanges;
  h.input.RegisterForControllerInputMessages = fn => {
    h.message = fn;
    return { unregister() { ++h.removed; } };
  };
  const stop = h.bind('L3+R3');
  await flush();
  const [button] = h.events;
  button('');
  button('L3+R3');
  h.message(0, 25, true);
  h.message(1, 41, true);
  assert.equal(h.presses, 0);
  h.message(0, 41, true);
  h.message(0, 41, true);
  h.message(0, 25, false);
  assert.equal(h.presses, 1);
  stop();
  assert.equal(h.removed, 1);
});

test('reused Steam controller slot cannot inherit a held chord', async () => {
  const h = harness(async () => false);
  delete h.input.RegisterForControllerStateChanges;
  h.input.RegisterForControllerInputMessages = fn => {
    h.message = fn;
    return { unregister() { ++h.removed; throw Error('Steam Input shut down'); } };
  };
  let list;
  h.input.RegisterForControllerListChanges = fn => {
    list = fn;
    return { unregister() { ++h.removed; } };
  };
  const stop = h.bind('L3+R3');
  await flush();
  h.message(0, 25, true);
  h.message(1, 25, true);
  list([{ nControllerIndex: 1 }]);
  list([{ nControllerIndex: 0 }, { nControllerIndex: 1 }]);
  h.message(0, 41, true);
  assert.equal(h.presses, 0);
  h.message(1, 41, true);
  assert.equal(h.presses, 1);
  stop();
  h.message(0, 25, true);
  assert.equal(h.presses, 1);
  assert.equal(h.removed, 2);
});

test('missing Decky device and unsupported state API fall back to message events', async () => {
  const h = harness(async () => { throw Error('no HID'); });
  h.input.RegisterForControllerStateChanges = () => { throw Error('unsupported'); };
  h.input.RegisterForControllerListChanges = () => { throw Error('unsupported'); };
  h.input.RegisterForControllerInputMessages = fn => {
    h.message = fn;
    return { unregister() { ++h.removed; } };
  };
  const stop = h.bind('L5');
  await flush();
  h.message(0, 33, true);
  h.message(0, 32, true);
  h.message(0, 32, true);
  stop();
  await flush();
  assert.equal(h.presses, 1);
  assert.equal(h.removed, 1);
  assert.deepEqual(h.calls, ['L5', '']);
});
