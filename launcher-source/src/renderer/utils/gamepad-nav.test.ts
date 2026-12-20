import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("starts the selected game on first A, navigates, and keeps modal input isolated", async () => {
  document.body.innerHTML = `
    <button id="settings">설정</button>
    <button class="main-start__link" disabled>게임 시작</button>
  `;
  const start = document.querySelector<HTMLButtonElement>(".main-start__link")!;
  const settings = document.querySelector<HTMLButtonElement>("#settings")!;
  const startClick = vi.fn();
  const settingsClick = vi.fn();
  start.onclick = startClick;
  settings.onclick = settingsClick;
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const now = vi.spyOn(performance, "now").mockReturnValue(100);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return {
        left: Number(this.dataset.left ?? 0),
        top: Number(this.dataset.top ?? (this === start ? 100 : 0)),
        width: Number(this.dataset.width ?? 20),
        height: 20,
      } as DOMRect;
    },
  );
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frame = callback;
    return 1;
  });
  start.scrollIntoView = vi.fn();
  settings.scrollIntoView = vi.fn();
  const buttons = Array.from({ length: 16 }, () => ({ pressed: false }));
  const pad = { connected: true, index: 0, buttons, axes: [0, 0] };
  vi.stubGlobal("navigator", { getGamepads: () => [pad] });
  let frame: FrameRequestCallback;
  const press = (button: number) => {
    buttons[button].pressed = true;
    frame(0);
    buttons[button].pressed = false;
    frame(0);
  };
  const { initGamepadNav } = await import("./gamepad-nav");
  initGamepadNav();
  press(0);
  expect(startClick).not.toHaveBeenCalled();
  start.disabled = false;
  press(0);
  expect(startClick).toHaveBeenCalledOnce();
  press(12);
  expect(document.activeElement).toBe(settings);
  press(0);
  expect(settingsClick).toHaveBeenCalledOnce();
  now.mockReturnValue(1000);
  pad.axes[1] = 1;
  frame!(0);
  pad.axes[1] = 0;
  expect(document.activeElement).toBe(start);

  const rows = [
    ["donate", 0, 150, 340],
    ["home", 0, 170, 165],
    ["trade", 175, 170, 165],
    ["lsfg", 0, 190, 165],
    ["mako", 175, 190, 165],
    ["play", 0, 210, 340],
  ] as const;
  for (const [id, left, top, width] of rows) {
    const button = document.createElement("button");
    button.id = id;
    button.scrollIntoView = vi.fn();
    Object.assign(button.dataset, { left, top, width });
    document.body.append(button);
  }
  document.getElementById("play")!.focus();
  press(12);
  expect(document.activeElement?.id).toBe("lsfg");
  press(15);
  expect(document.activeElement?.id).toBe("mako");
  press(12);
  expect(document.activeElement?.id).toBe("trade");
  press(14);
  expect(document.activeElement?.id).toBe("home");
  press(12);
  expect(document.activeElement?.id).toBe("donate");

  const modal = document.createElement("div");
  modal.setAttribute("aria-modal", "true");
  modal.innerHTML = "<button data-gamepad-cancel>취소</button>";
  document.body.append(modal);
  const cancel = modal.querySelector("button")!;
  const close = vi.fn(() => modal.remove());
  cancel.onclick = close;
  press(0);
  expect(document.activeElement).toBe(cancel);
  expect(startClick).toHaveBeenCalledOnce();
  expect(close).not.toHaveBeenCalled();
  // The maintenance dialog puts a secondary link before the close action.
  const openInspection = vi.fn();
  const link = document.createElement("button");
  link.className = "btn-confirm-secondary";
  link.onclick = openInspection;
  modal.prepend(link);
  press(1);
  expect(openInspection).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();

  // A secondary action may turn a preference off. B must not invoke it if
  // the true cancel action is disabled, including during an IPC write.
  document.body.append(modal);
  cancel.disabled = true;
  press(1);
  expect(openInspection).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();

  // The path dialog is rendered before Settings, but sits on top of it.
  // Its registry confirmation is positioned relative to the path dialog.
  document.body.innerHTML = `
    <div class="game-path-modal-overlay" style="z-index:12000">
      <div class="game-path-confirm-overlay" style="z-index:20">
        <button data-gamepad-cancel id="cancel-path"></button>
      </div>
    </div>
    <div class="settings-overlay" style="z-index:11000">
      <button class="settings-close-btn-inline"></button>
    </div>
  `;
  const cancelPath = vi.fn();
  document.getElementById("cancel-path")!.onclick = cancelPath;
  const closeSettings = vi.fn();
  document.querySelector<HTMLElement>(".settings-close-btn-inline")!.onclick = closeSettings;
  press(1);
  expect(closeSettings).not.toHaveBeenCalled();
  expect(cancelPath).toHaveBeenCalledOnce();
});

it("activates custom buttons once and confines keyboard input to the top dialog", async () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    { width: 40, height: 22 } as DOMRect,
  );
  vi.stubGlobal("requestAnimationFrame", () => 1);
  const { initGamepadNav } = await import("./gamepad-nav");
  initGamepadNav();
  document.body.innerHTML = '<img tabindex="0" role="button" aria-label="POE2 선택">';
  const logo = document.querySelector("img")!;
  const switchGame = vi.fn();
  logo.onclick = switchGame;
  const key = (key: string, extra?: KeyboardEventInit) =>
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", {
      key, bubbles: true, cancelable: true, ...extra,
    }));
  logo.focus();
  key("Enter");
  key(" ", { repeat: true });
  key(" ");
  expect(switchGame).toHaveBeenCalledTimes(2);
  logo.setAttribute("aria-disabled", "true");
  key("Enter");
  expect(switchGame).toHaveBeenCalledTimes(2);
  logo.removeAttribute("aria-disabled");
  document.body.insertAdjacentHTML("beforeend", `
    <div class="game-path-modal-overlay">
      <button data-gamepad-cancel>닫기</button>
      <div class="game-path-confirm-overlay">
        <button id="cancel" data-gamepad-cancel>취소</button>
        <button id="apply">레지스트리에 반영</button>
      </div>
    </div>
  `);
  const cancel = document.getElementById("cancel")!;
  const apply = document.getElementById("apply")!;
  const dismiss = vi.fn();
  cancel.onclick = dismiss;
  expect(key("Enter")).toBe(false);
  expect(switchGame).toHaveBeenCalledTimes(2);
  logo.focus();
  expect(key("Tab")).toBe(false);
  expect(document.activeElement).toBe(cancel);
  key("Tab", { shiftKey: true });
  expect(document.activeElement).toBe(apply);
  key("Tab");
  expect(document.activeElement).toBe(cancel);
  key("Escape");
  expect(dismiss).toHaveBeenCalledOnce();
  logo.focus();
  key("Escape");
  expect(dismiss).toHaveBeenCalledTimes(2);
  key("Escape", { repeat: true });
  expect(dismiss).toHaveBeenCalledTimes(2);
});

it("keeps Chromium input asleep through bridge startup and transient gaps", async () => {
  vi.resetModules();
  vi.useFakeTimers();
  try {
    const browser = vi.fn(() => []);
    const native = vi
      .fn()
      .mockResolvedValue({ buttons: Array(16).fill(false), axes: [0, 0] })
      .mockResolvedValueOnce(null);
    vi.stubGlobal("navigator", { getGamepads: browser });
    vi.stubGlobal("electronAPI", { getNativeGamepad: native });
    const listen = vi.spyOn(window, "addEventListener");
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { initGamepadNav } = await import("./gamepad-nav");
    initGamepadNav();
    await vi.advanceTimersByTimeAsync(3200);
    expect(native.mock.calls.length).toBeGreaterThan(3);
    expect(browser).not.toHaveBeenCalled();
    expect(
      listen.mock.calls.some(([name]) => name === "gamepadconnected"),
    ).toBe(false);
    const button = document.createElement("button");
    document.body.append(button);
    button.focus();
    const select = vi.fn();
    button.onclick = select;
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue(
      { width: 32, height: 24 } as DOMRect,
    );
    const held = { buttons: [true], axes: [0, 0] };
    native.mockResolvedValueOnce(held).mockResolvedValueOnce(null)
      .mockResolvedValueOnce(held);
    await vi.advanceTimersByTimeAsync(100);
    expect(select).toHaveBeenCalledTimes(1);
    native.mockResolvedValueOnce(held);
    await vi.advanceTimersByTimeAsync(50);
    expect(select).toHaveBeenCalledTimes(2);
    // A late read queued before the game hid the launcher must not press A
    // after returning, but subsequent fresh button presses still work.
    let finish!: (state: typeof held) => void;
    const pending = new Promise<typeof held>((done) => { finish = done; });
    native.mockImplementationOnce(() => pending);
    await vi.advanceTimersByTimeAsync(25);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    // The controller may still report a held game button when the bridge
    // resumes. It must be released before a new launcher click.
    native.mockResolvedValueOnce(held).mockResolvedValueOnce(held);
    finish(held);
    await vi.advanceTimersByTimeAsync(75);
    expect(select).toHaveBeenCalledTimes(2);
    native.mockResolvedValueOnce(held);
    await vi.advanceTimersByTimeAsync(50);
    expect(select).toHaveBeenCalledTimes(3);
    native.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(3400);
    expect(browser).toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("waits for a new A press on a recreated launcher after the game exits", async () => {
  const originalUrl = window.location.href;
  vi.resetModules();
  vi.useFakeTimers();
  try {
    window.history.replaceState(null, "", "?resume=1");
    const button = document.createElement("button");
    button.className = "main-start__link";
    const launch = vi.fn();
    button.onclick = launch;
    document.body.append(button);
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue(
      { width: 100, height: 40 } as DOMRect,
    );
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const state = { buttons: [true], axes: [0, 0] };
    const native = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(state);
    vi.stubGlobal("electronAPI", { getNativeGamepad: native });
    const { initGamepadNav } = await import("./gamepad-nav");
    initGamepadNav();
    await vi.advanceTimersByTimeAsync(150);
    expect(launch).not.toHaveBeenCalled();
    state.buttons[0] = false;
    await vi.advanceTimersByTimeAsync(25);
    state.buttons[0] = true;
    await vi.advanceTimersByTimeAsync(100);
    expect(launch).toHaveBeenCalledOnce();
  } finally {
    window.history.replaceState(null, "", originalUrl);
    vi.useRealTimers();
  }
});
