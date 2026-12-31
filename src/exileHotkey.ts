import { addEventListener, callable, removeEventListener, toaster } from '@decky/api';

export const HOTKEYS = ['L5', 'R5', 'L4', 'R4', 'L3+R3', 'L3', 'R3'] as const;
type Hotkey = typeof HOTKEYS[number];
type Controller = { unControllerIndex: number; ulButtons: number; ulUpperButtons: number };
type Registration = { unregister(): void };
declare const SteamClient: {
  Input?: {
    RegisterForControllerStateChanges?(fn: (states: Controller[]) => void): Registration;
    RegisterForControllerInputMessages?(fn: (pad: number, button: number, down: boolean) => void): Registration;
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
  function update(pad: number, bits: number) {
    const previous = held.get(pad) || 0;
    if (bits === previous) return;
    if (bits) held.set(pad, bits);
    else held.delete(pad);
    if (bits === mask) press();
  }
  try {
    const states = input.RegisterForControllerStateChanges?.(changes => {
      for (const state of changes) {
        const bits = first.bit >= 32 ? state.ulUpperButtons : state.ulButtons;
        update(state.unControllerIndex, Number(bits) & mask);
      }
    });
    if (states) return states;
  } catch { /* Some Steam clients only expose menu input messages. */ }
  return input.RegisterForControllerInputMessages?.((pad, code, down) => {
    const button = code === first.code ? first : code === second?.code ? second : undefined;
    if (!button) return;
    const bit = 1 << (button.bit % 32);
    const previous = held.get(pad) || 0;
    update(pad, down ? previous | bit : previous & ~bit);
  });
}

const bindDevice = callable<[string], boolean>('exiledeck_bind');
// A late unbind must never detach a newer selection.
let pending = Promise.resolve();
let dispose: (() => void) | undefined;

export function bindHotkey(key: string, press: () => void): () => void {
  dispose?.();
  const hotkey = HOTKEYS.find(k => k === key);
  if (!hotkey) return () => {};
  let active = true;
  let fallback: Registration | undefined;
  const useSteam = () => {
    if (!active || fallback) return;
    try {
      fallback = steamInput(hotkey, () => { if (active) press(); });
    } catch { /* Incompatible Steam Input version. */ }
    if (!fallback) toaster?.toast({ title: 'ExileDeck', body: '단축키를 연결하지 못했습니다. 컨트롤러를 확인하고 시세 조회를 껐다 켜 주세요.' });
  };
  const onButton = (button: string) => {
    if (!active || fallback) return;
    if (button === '') useSteam();
    else if (button === hotkey) press();
  };
  addEventListener('exiledeck_button', onButton);
  pending = pending.then(async () => {
    // The Steam UI may stop delivering rear buttons while a game is focused.
    if (active && !await bindDevice(hotkey)) useSteam();
  }).catch(useSteam);
  dispose = () => {
    if (!active) return;
    active = false;
    dispose = undefined;
    pending = pending.then(async () => { await bindDevice(''); }).catch(() => {});
    removeEventListener('exiledeck_button', onButton);
    fallback?.unregister();
  };
  return dispose;
}
