const { strict: assert } = require('node:assert');
const { readFileSync } = require('node:fs');
const { transformSync } = require('esbuild');
const { test } = require('node:test');
const flush = () => new Promise(resolve => setImmediate(resolve));

function harness(native, apiOverrides = {}) {
  const data = { calls: [], events: new Set(), presses: 0, input: {}, removed: 0 };
  const api = {
    callable(name) {
      assert.equal(name, 'price_check_bind');
      return key => { data.calls.push(key); return native(key); };
    },
    addEventListener(name, fn) { assert.equal(name, 'price_check_button'); data.events.add(fn); },
    removeEventListener(name, fn) { assert.equal(name, 'price_check_button'); data.events.delete(fn); },
    ...apiOverrides,
  };
  data.input.RegisterForControllerStateChanges = fn => {
    data.state = fn;
    return { unregister() { ++data.removed; } };
  };
  const source = readFileSync('src/priceHotkey.ts', 'utf8');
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

test('an old button message cannot open the overlay before rebinding is confirmed', async () => {
  let complete;
  const h = harness(key => key ? new Promise(resolve => complete = resolve) : true);
  const stop = h.bind('L5');
  await flush();
  const [button] = h.events;
  button('L5');
  assert.equal(h.presses, 0);
  complete(true);
  await flush();
  button('L5');
  assert.equal(h.presses, 1);
  stop();
});

test('Steam input can open and dispose even if Decky event registration fails', async () => {
  const h = harness(async () => true, {
    addEventListener() { throw Error('bridge unavailable'); },
    removeEventListener() { throw Error('shutdown'); },
  });
  const stop = h.bind('L5');
  await flush();
  assert.deepEqual(h.calls, ['L5']);
  h.state([{unControllerIndex: 0, ulButtons: 1 << 15}]);
  assert.equal(h.presses, 1);
  stop();
  await flush();
  assert.equal(h.removed, 1);
  assert.deepEqual(h.calls, ['L5', '']);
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
  h.message(0, 41, 'false');
  h.message(0, 41, 2);
  h.message(1, 41, true);
  assert.equal(h.presses, 0);
  h.message(0, 41, 1);
  h.message(0, 41, true);
  h.message(0, 25, false);
  assert.equal(h.presses, 1);
  stop();
  assert.equal(h.removed, 1);
});

test('a reconnected controller replaces Steam input and can disconnect again', async () => {
  const h = harness(async () => true);
  const stop = h.bind('L5');
  await flush();
  const [button] = h.events;
  const steam = () => { h.state([{unControllerIndex: 0, ulButtons: 1 << 15}]); h.state([{unControllerIndex: 0, ulButtons: 0}]); };
  button('');
  steam();
  button('L5');
  assert.equal(h.presses, 1);
  button('ready');
  assert.equal(h.removed, 1);
  button('L5');
  assert.equal(h.presses, 2);
  button('');
  steam();
  assert.equal(h.presses, 3);
  stop();
  button('ready');
  button('L5');
  assert.equal(h.presses, 3);
  assert.equal(h.removed, 2);
  await flush();
  assert.deepEqual(h.calls, ['L5', '']);
});

test('an already held key in Steam’s initial subscription snapshot waits for release', async () => {
  const h = harness(async () => false);
  const held = {unControllerIndex: 0, ulButtons: 1 << 15};
  h.input.RegisterForControllerStateChanges = fn => {
    h.state = fn;
    fn([held]);
    return { unregister() {} };
  };
  const stop = h.bind('L5');
  await flush();
  h.state([held]);
  assert.equal(h.presses, 0);
  h.state([{...held, ulButtons: 0}, held]);
  assert.equal(h.presses, 1);
  stop();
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

test('Steam pad replacement in the same slot clears only its partial chord', async () => {
  const h = harness(async () => false);
  delete h.input.RegisterForControllerStateChanges;
  h.input.RegisterForControllerInputMessages = fn => {
    h.message = fn;
    return { unregister() {} };
  };
  h.input.RegisterForControllerListChanges = fn => {
    h.list = fn;
    return { unregister() {} };
  };
  const stop = h.bind('L3+R3');
  await flush();
  const list = first => h.list([
    { nControllerIndex: 0, unUniqueID: first },
    { nControllerIndex: 1, unUniqueID: 45 },
  ]);
  list(12);
  h.message(0, 25, true);
  h.message(1, 25, true);
  list(undefined); // A partial report must not erase the previously observed identities.
  list(32); // Steam combined disconnect and reconnect into one change.
  h.message(0, 41, true);
  assert.equal(h.presses, 0);
  h.message(1, 41, true);
  assert.equal(h.presses, 1);
  list(32);
  h.message(0, 25, true);
  assert.equal(h.presses, 2);
  stop();
});

test('changing hotkeys during a slow bind skips device calls for superseded selections', async () => {
  let finish;
  const h = harness(key => key === 'L5' ? new Promise(resolve => finish = resolve) : true);
  h.bind('L5');
  await flush();
  h.bind('L4');
  h.bind('L3+R3');
  h.bind('R4');
  const stop = h.bind('R5');
  assert.deepEqual(h.calls, ['L5']);
  finish(true);
  await flush();
  assert.deepEqual(h.calls, ['L5', '', 'R5']);
  assert.equal(h.events.size, 1);
  const [button] = h.events;
  button('L5');
  button('R5');
  assert.equal(h.presses, 1);
  stop();
  await flush();
  assert.deepEqual(h.calls, ['L5', '', 'R5', '']);
  assert.equal(h.events.size, 0);
});

test('partial Steam state reports do not release held rear buttons or create phantom presses', async () => {
  const h = harness(async () => false);
  h.input.RegisterForControllerListChanges = fn => {
    h.list = fn;
    return { unregister() {} };
  };
  const stop = h.bind('R4');
  await flush();
  const held = {unControllerIndex: 0, ulButtons: 0, ulUpperButtons: 1 << 10};
  h.list([{nControllerIndex: 0}]);
  h.state([held]);
  h.list([null]);
  h.state(null);
  h.state([{unControllerIndex: 0, ulButtons: 0}, held]);
  h.state([{...held, ulUpperButtons: null}, held]);
  h.state([{...held, unControllerIndex: undefined}, {...held, unControllerIndex: -1}]);
  assert.equal(h.presses, 1);
  h.state([{...held, ulUpperButtons: 0}, held]);
  assert.equal(h.presses, 2);
  h.state([{...held, ulUpperButtons: '0'}, {...held, ulUpperButtons: String(held.ulUpperButtons)}]);
  assert.equal(h.presses, 3);
  for (const bad of ['', 0x100000000, '4294967296', -0x100000000, Infinity]) {
    h.state([{...held, ulUpperButtons: bad}, held]);
    assert.equal(h.presses, 3, 'out-of-range input cannot act as a release');
  }
  h.state([{...held, ulUpperButtons: 0}, {...held, ulUpperButtons: -2147482624}]);
  assert.equal(h.presses, 4, 'signed 32-bit reports remain supported');
  stop();
});

test('late Steam input from a disconnected pad cannot complete a chord on its replacement', async () => {
  const h = harness(async () => false);
  delete h.input.RegisterForControllerStateChanges;
  h.input.RegisterForControllerInputMessages = fn => {
    h.message = fn;
    return { unregister() {} };
  };
  h.input.RegisterForControllerListChanges = fn => {
    h.list = fn;
    return { unregister() {} };
  };
  const stop = h.bind('L3+R3');
  await flush();
  h.list([{ nControllerIndex: 0, unUniqueID: 41 }]);
  h.list([]);
  h.message(0, 25, true);
  h.message(0, 41, true);
  assert.equal(h.presses, 0);
  h.message(0, 41, false);
  h.list([{ nControllerIndex: 0, unUniqueID: 42 }]);
  h.message(0, 41, true);
  assert.equal(h.presses, 0);
  h.message(0, 25, true);
  assert.equal(h.presses, 1);
  stop();
});
