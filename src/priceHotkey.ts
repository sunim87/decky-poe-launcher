import { addEventListener, callable, removeEventListener, toaster } from '@decky/api';

export const HOTKEYS = ['L5', 'R5', 'L4', 'R4', 'L3+R3', 'L3', 'R3'] as const;
type Hotkey = typeof HOTKEYS[number];
type Controller = { unControllerIndex: number; ulButtons?: number | string; ulUpperButtons?: number | string };
type Registration = { unregister(): void };
declare const SteamClient: {
  Input?: {
    RegisterForControllerStateChanges?(fn: (states: Controller[]) => void): Registration;
    RegisterForControllerInputMessages?(fn: (pad: number, button: number, down: boolean | 0 | 1) => void): Registration;
    RegisterForControllerListChanges?(fn: (pads: { nControllerIndex: number; unUniqueID?: number }[]) => void): Registration;
  };
};

// Steam reports the Deck controller bitmap in two 32-bit halves.
const buttons = {
  L5: { bit: 15, code: 32 }, R5: { bit: 16, code: 33 },
  L4: { bit: 41, code: 44 }, R4: { bit: 42, code: 45 },
  L3: { bit: 22, code: 25 }, R3: { bit: 26, code: 41 },
};

function steamInput(key: Hotkey, press: () => void) {
  const input = typeof SteamClient !== 'undefined' && SteamClient.Input;
  if (!input) return;
  const first = key === 'L3+R3' ? buttons.L3 : buttons[key];
  const second = key === 'L3+R3' ? buttons.R3 : undefined;
  const mask = (1 << (first.bit % 32)) | (second ? 1 << second.bit : 0);
  const held = new Map<number, number>();
  // Before the first list (or on older clients) input events are all we have.
  let devices: Map<number, number | undefined> | undefined;
  let events: Registration | undefined;
  function update(pad: number, bits: number) {
    if (!Number.isInteger(pad) || pad < 0 || (devices && !devices.has(pad))) return;
    const previous = held.get(pad) || 0;
    if (bits === previous) return;
    if (bits) held.set(pad, bits);
    else held.delete(pad);
    // A synchronous registration snapshot describes keys already held.
    if (events && bits === mask) press();
  }
  try {
    events = input.RegisterForControllerStateChanges?.(changes => {
      if (!Array.isArray(changes)) return;
      for (const state of changes) {
        // A missing half of a partial state report is not a button release.
        const raw = first.bit >= 32 ? state?.ulUpperButtons : state?.ulButtons;
        const bits = typeof raw === 'string' && /^-?\d{1,10}$/.test(raw) ? Number(raw) : raw;
        // Bitwise operators would wrap an oversized report into a false release.
        if (typeof bits !== 'number' || !Number.isInteger(bits) || bits < -0x80000000 || bits > 0xffffffff) continue;
        update(state.unControllerIndex, bits & mask);
      }
    });
  } catch { /* Some Steam clients only expose menu input messages. */ }
  events ??= input.RegisterForControllerInputMessages?.((pad, code, down) => {
    const button = code === first.code ? first : code === second?.code ? second : undefined;
    if (!button || (typeof down !== 'boolean' && down !== 0 && down !== 1)) return;
    const bit = 1 << (button.bit % 32);
    const previous = held.get(pad) || 0;
    update(pad, down ? previous | bit : previous & ~bit);
  });
  if (!events) return;
  // Steam can reuse a disconnected pad's index without sending its release.
  let list: Registration | undefined;
  try {
    list = input.RegisterForControllerListChanges?.(pads => {
      if (!Array.isArray(pads)) return;
      const next = new Map<number, number | undefined>();
      for (const pad of pads) {
        if (!Number.isInteger(pad?.nControllerIndex)) return;
        const index = pad.nControllerIndex;
        next.set(index, pad.unUniqueID ?? devices?.get(index));
      }
      for (const pad of held.keys()) {
        const before = devices?.get(pad), after = next.get(pad);
        if (!next.has(pad) || (before != null && after != null && before !== after)) held.delete(pad);
      }
      devices = next;
    });
  } catch { /* Optional on older Steam clients. */ }
  return { unregister() {
    try { events?.unregister(); } finally { list?.unregister(); }
  }};
}

const bindDevice = callable<[string], boolean>('price_check_bind');
// A late unbind must never detach a newer selection.
let pending = Promise.resolve();
let dispose: (() => void) | undefined;

export function bindHotkey(key: string, press: () => void): () => void {
  dispose?.();
  const hotkey = HOTKEYS.find(k => k === key);
  if (!hotkey) return () => {};
  let active = true;
  let started = false;
  let bound = false;
  let listening = false;
  let fallback: Registration | undefined;
  const useSteam = () => {
    if (!active || fallback) return;
    try {
      fallback = steamInput(hotkey, () => { if (active) press(); });
    } catch { /* Incompatible Steam Input version. */ }
    if (!fallback) {
      try {
        toaster?.toast({ title: 'POE2 시세 조회', body: '단축키를 연결하지 못했습니다. 컨트롤러를 확인하고 시세 조회를 껐다 켜 주세요.' });
      } catch { /* Keep the bind queue usable while Decky is shutting down. */ }
    }
  };
  const onButton = (button: string) => {
    if (!active || !started) return;
    if (button === 'ready') {
      // The controller is back. Keep only one input source so a press counts once.
      if (!bound) return;
      listening = true;
      const old = fallback;
      fallback = undefined;
      try { old?.unregister(); } catch { /* Steam Input may have already shut down. */ }
      return;
    }
    if (fallback) return;
    // The previous listener's last message can arrive during a rebind.
    if (button === '') {
      listening = false;
      if (bound) useSteam();
    } else if (bound && listening && button === hotkey) press();
  };
  try {
    addEventListener('price_check_button', onButton);
    listening = true;
  } catch { /* Steam input still needs the backend overlay initialized below. */ }
  pending = pending.then(async () => {
    if (!active) return;
    started = true;
    // The Steam UI may stop delivering rear buttons while a game is focused.
    bound = await bindDevice(hotkey);
    if (!bound || !listening) useSteam();
  }).catch(useSteam);
  dispose = () => {
    if (!active) return;
    active = false;
    dispose = undefined;
    // A superseded selection still in the queue never touched the device.
    if (started) pending = pending.then(async () => { await bindDevice(''); }).catch(() => {});
    try { removeEventListener('price_check_button', onButton); } catch { /* Decky disconnected. */ }
    try { fallback?.unregister(); } catch { /* Steam Input may have already shut down. */ }
  };
  return dispose;
}
