import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  BrowserWindow,
  ipcMain,
  type BrowserWindowConstructorOptions,
  type HandlerDetails,
  type IpcMainInvokeEvent,
} from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KAKAO_SECURITY_CENTER_URL } from "../../shared/kakao-url-policy";
import { InactiveWindowVisibilityHandler } from "../events/handlers/InactiveWindowVisibilityHandler";
import { EventType, type AppContext, type ConfigChangeEvent } from "../events/types";
import { GameUi } from "../game/launch-memory";
import {
  KakaoSecurityCenterWindowManager,
  SECURITY_CENTER_WINDOW_ARG,
  isAllowedSecurityCenterPopupUrl,
  registerKakaoSecurityCenterIpc,
} from "../kakao/security-center-window";
import { KAKAO_PARTITION } from "../kakao/session";

vi.mock("electron", () => ({
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
  },
  ipcMain: {
    handle: vi.fn(),
  },
}));

vi.mock("../game/KakaoDirectLaunch", () => ({
  isKakaoStarterUrl: (url: string) =>
    /^(kakaogamesstarter|daumgamestarter):\/\//i.test(url),
}));

vi.mock("../utils/logger", () => ({
  logger: {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

type OpenHandler = (details: HandlerDetails) => Electron.WindowOpenHandlerResponse;

interface MockWindow {
  id: number;
  title: string;
  destroyed: boolean;
  minimized: boolean;
  visible: boolean;
  openHandler?: OpenHandler;
  windowListeners: Map<string, Array<(...args: unknown[]) => void>>;
  wcListeners: Map<string, Array<(...args: unknown[]) => void>>;
  webContents: {
    id: number;
    mainFrame: object;
    isDestroyed: () => boolean;
    setWindowOpenHandler: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    emit: (event: string, ...args: unknown[]) => void;
  };
  isDestroyed: () => boolean;
  isMinimized: () => boolean;
  isVisible: () => boolean;
  restore: ReturnType<typeof vi.fn>;
  show: ReturnType<typeof vi.fn<() => void>>;
  showInactive: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  moveTop: ReturnType<typeof vi.fn>;
  hide: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn<() => void>>;
  destroy: ReturnType<typeof vi.fn<() => void>>;
  loadURL: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn<(event: string, listener: (...args: unknown[]) => void) => void>>;
  emit: (event: string, ...args: unknown[]) => void;
}

function createMockWindow(id: number): MockWindow {
  const windowListeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const wcListeners = new Map<string, Array<(...args: unknown[]) => void>>();

  const win: MockWindow = {
    id,
    title: "",
    destroyed: false,
    minimized: false,
    visible: false,
    windowListeners,
    wcListeners,
    webContents: {
      id: id + 100,
      mainFrame: {},
      isDestroyed: () => win.destroyed,
      setWindowOpenHandler: vi.fn((handler: OpenHandler) => {
        win.openHandler = handler;
      }),
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        const list = wcListeners.get(event) ?? [];
        list.push(listener);
        wcListeners.set(event, list);
      }),
      emit: (event: string, ...args: unknown[]) => {
        for (const listener of wcListeners.get(event) ?? []) {
          listener(...args);
        }
      },
    },
    isDestroyed: () => win.destroyed,
    isMinimized: () => win.minimized,
    isVisible: () => win.visible,
    restore: vi.fn(() => {
      win.minimized = false;
    }),
    show: vi.fn(() => {
      win.visible = true;
    }),
    showInactive: vi.fn(() => {
      win.visible = true;
    }),
    focus: vi.fn(),
    moveTop: vi.fn(),
    hide: vi.fn(() => {
      win.visible = false;
    }),
    close: vi.fn(() => {
      win.destroyed = true;
      win.emit("closed");
    }),
    destroy: vi.fn(() => {
      win.destroyed = true;
      win.emit("closed");
    }),
    loadURL: vi.fn(async () => undefined),
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const list = windowListeners.get(event) ?? [];
      list.push(listener);
      windowListeners.set(event, list);
    }),
    emit: (event: string, ...args: unknown[]) => {
      for (const listener of windowListeners.get(event) ?? []) {
        listener(...args);
      }
    },
  };

  return win;
}

const getHandler = (channel: string) => {
  const call = vi
    .mocked(ipcMain.handle)
    .mock.calls.find(([registered]) => registered === channel);
  if (!call) {
    throw new Error(`IPC handler not registered: ${channel}`);
  }
  return call[1];
};

describe("KakaoSecurityCenterWindowManager", () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("DIST", path.resolve("dist"));
    vi.stubEnv("VITE_DEV_SERVER_URL", "http://localhost:5173/");
  });

  it("allows only trusted HTTPS verification pages and blank form targets", () => {
    expect(isAllowedSecurityCenterPopupUrl("")).toBe(true);
    expect(isAllowedSecurityCenterPopupUrl("about:blank")).toBe(true);
    expect(
      isAllowedSecurityCenterPopupUrl("https://security-center.kakaogames.com/verify"),
    ).toBe(true);
    for (const url of [
      "https://identification.kakaogames.com/cert/kakao/init",
      "https://accounts.kakao.com/login",
      "https://kauth.kakao.com/oauth/authorize",
      "https://member.kakaogames.com/login",
      "https://logins.daum.net/",
      "https://safe.ok-name.co.kr/",
      "https://card.ok-name.co.kr/",
      "https://web-data-cdn.kakaogames.com/tube/live/agreement/terms",
    ]) {
      expect(isAllowedSecurityCenterPopupUrl(url), url).toBe(true);
    }
    for (const url of [
      "https://example.com/auth",
      "http://security-center.kakaogames.com/",
      "https://security-center.kakaogames.com.example.com/",
      "https://security-center.kakaogames.com@example.com/",
      "https://user:pass@security-center.kakaogames.com/",
      "https://security-center.kakaogames.com:4443/",
      "https://web-data-cdn.kakaogames.com/download/",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "blob:https://accounts.kakao.com/test",
      "ftp://example.com",
      "invalid",
    ]) {
      expect(isAllowedSecurityCenterPopupUrl(url), url).toBe(false);
    }
  });

  it("checks frame navigation and redirects even for blank popups", () => {
    const root = createMockWindow(1);
    const popup = createMockWindow(2);
    const queue = [root, popup];
    const manager = new KakaoSecurityCenterWindowManager({
      createWindow: () => queue.shift() as unknown as BrowserWindow,
    });
    manager.open();
    const response = root.openHandler?.({ url: "about:blank" } as HandlerDetails);
    if (response?.action !== "allow" || !response.createWindow) {
      throw new Error("Expected blank popup");
    }
    response.createWindow({});
    for (const win of [root, popup]) {
      for (const event of ["will-frame-navigate", "will-redirect"]) {
        const preventDefault = vi.fn();
        win.webContents.emit(event, { url: "https://identification.kakaogames.com/", preventDefault });
        expect(preventDefault).not.toHaveBeenCalled();
        win.webContents.emit(event, { url: "https://example.com/", preventDefault });
        expect(preventDefault).toHaveBeenCalledOnce();
      }
    }
  });

  it("rejects a replaced main document when opening the security center", () => {
    const win = createMockWindow(1);
    const open = vi.fn(() => true);
    registerKakaoSecurityCenterIpc({
      getMainWindow: () => win as unknown as BrowserWindow, canOpen: () => true, manager: { open },
    });
    const handler = getHandler("account:open-security-center");
    const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame } as unknown as IpcMainInvokeEvent;
    for (const url of ["about:blank", "file:///other/index.html", "https://accounts.kakao.com/login", "http://localhost:5173/other"]) {
      Object.assign(win.webContents.mainFrame, { url });
      expect(handler(event)).toBe(false);
    }
    expect(open).not.toHaveBeenCalled();
    Object.assign(win.webContents.mainFrame, { url: "http://localhost:5173/#settings" });
    expect(handler(event)).toBe(true);
    vi.stubEnv("VITE_DEV_SERVER_URL", "invalid");
    expect(handler(event)).toBe(false);
  });

  it("validates sender, main frame, main window lifecycle, and canOpen in IPC handler", () => {
    const mainWin = createMockWindow(1);
    Object.assign(mainWin.webContents.mainFrame, { url: pathToFileURL(path.resolve("dist/index.html")).href + "?resume=1" });
    const otherWin = createMockWindow(2);
    const open = vi.fn(() => true);
    let currentMain: MockWindow | null = mainWin;
    let allowOpen = true;

    registerKakaoSecurityCenterIpc({
      getMainWindow: () => currentMain as unknown as BrowserWindow | null,
      canOpen: () => allowOpen,
      manager: { open },
    });

    const handler = getHandler("account:open-security-center");
    const validEvent = {
      sender: mainWin.webContents,
      senderFrame: mainWin.webContents.mainFrame,
    } as unknown as IpcMainInvokeEvent;

    currentMain = null;
    expect(handler(validEvent)).toBe(false);

    currentMain = mainWin;
    mainWin.destroyed = true;
    expect(handler(validEvent)).toBe(false);
    mainWin.destroyed = false;

    expect(
      handler({
        sender: otherWin.webContents,
        senderFrame: otherWin.webContents.mainFrame,
      } as unknown as IpcMainInvokeEvent),
    ).toBe(false);

    expect(
      handler({
        sender: mainWin.webContents,
        senderFrame: {},
      } as unknown as IpcMainInvokeEvent),
    ).toBe(false);

    allowOpen = false;
    expect(handler(validEvent)).toBe(false);
    expect(open).not.toHaveBeenCalled();

    allowOpen = true;
    expect(handler(validEvent)).toBe(true);
    expect(open).toHaveBeenCalledOnce();
  });

  it("opens a standalone visible Kakao-partitioned window without preload and handles load errors", async () => {
    const createdOptions: BrowserWindowConstructorOptions[] = [];
    const onWindowClosed = vi.fn();
    let created: MockWindow | undefined;

    const manager = new KakaoSecurityCenterWindowManager({
      icon: "/tmp/icon.ico",
      onWindowClosed,
      createWindow: (opts) => {
        createdOptions.push(opts);
        const win = createMockWindow(10);
        created = win;
        win.loadURL.mockRejectedValueOnce(
          Object.assign(new Error("aborted"), { code: "ERR_ABORTED" }),
        );
        // Simulate synchronous Electron browser-window-created during construction.
        expect(manager.claimCreatedWindow(win as unknown as BrowserWindow)).toBe(true);
        return win as unknown as BrowserWindow;
      },
    });

    expect(manager.open()).toBe(true);
    expect(created).toBeDefined();
    expect(createdOptions).toHaveLength(1);
    expect(createdOptions[0]).toMatchObject({
      show: true,
      autoHideMenuBar: true,
      icon: "/tmp/icon.ico",
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        partition: KAKAO_PARTITION,
        additionalArguments: [SECURITY_CENTER_WINDOW_ARG],
      },
    });
    expect(createdOptions[0].webPreferences?.preload).toBeUndefined();
    expect(created!.show).toHaveBeenCalledOnce();
    expect(created!.focus).toHaveBeenCalledOnce();
    expect(created!.moveTop).toHaveBeenCalledOnce();
    expect(created!.loadURL).toHaveBeenCalledExactlyOnceWith(KAKAO_SECURITY_CENTER_URL);
    expect(created!.webContents.setWindowOpenHandler).toHaveBeenCalledOnce();
    expect(manager.owns(created as unknown as BrowserWindow)).toBe(true);
    expect(manager.ownsId(10)).toBe(true);

    await Promise.resolve();

    created!.close();
    expect(onWindowClosed).toHaveBeenCalledOnce();
    expect(manager.getWindow()).toBeNull();
    expect(manager.ownsId(10)).toBe(false);

    // Reopening after close creates a fresh window and handles generic rejection gracefully.
    const second = createMockWindow(11);
    second.loadURL.mockRejectedValueOnce(new Error("network failed"));
    const reopenedManager = new KakaoSecurityCenterWindowManager({
      createWindow: () => second as unknown as BrowserWindow,
    });
    expect(reopenedManager.open()).toBe(true);
    await Promise.resolve();
    expect(reopenedManager.getWindow()).toBeNull();
    expect(second.destroy).toHaveBeenCalledOnce();
  });

  it("reuses and restores an existing window instead of creating duplicates", () => {
    const created = createMockWindow(20);
    const createWindow = vi.fn(() => created as unknown as BrowserWindow);
    const manager = new KakaoSecurityCenterWindowManager({ createWindow });

    manager.open();
    created.show.mockClear();
    created.focus.mockClear();
    created.moveTop.mockClear();
    created.loadURL.mockClear();

    expect(manager.open()).toBe(true);
    expect(createWindow).toHaveBeenCalledOnce();
    expect(created.restore).not.toHaveBeenCalled();
    expect(created.show).toHaveBeenCalledOnce();
    expect(created.focus).toHaveBeenCalledOnce();
    expect(created.moveTop).toHaveBeenCalledOnce();
    expect(created.loadURL).not.toHaveBeenCalled();

    created.minimized = true;
    expect(manager.open()).toBe(true);
    expect(created.restore).toHaveBeenCalledOnce();
    expect(createWindow).toHaveBeenCalledOnce();
  });

  it("releases a lost renderer and allows reopening without leaving authentication windows behind", () => {
    const root = createMockWindow(30);
    const popup = createMockWindow(31);
    const replacement = createMockWindow(32);
    const queue = [root, popup, replacement];
    const manager = new KakaoSecurityCenterWindowManager({
      createWindow: () => queue.shift() as unknown as BrowserWindow,
    });
    manager.open();
    const response = root.openHandler?.({ url: "about:blank" } as HandlerDetails);
    if (response?.action !== "allow" || !response.createWindow) throw new Error("Missing popup");
    response.createWindow({});
    root.webContents.emit("render-process-gone", {}, { reason: "oom" });
    expect(root.destroy).toHaveBeenCalledOnce();
    expect(popup.destroy).toHaveBeenCalledOnce();
    expect(manager.getWindow()).toBeNull();
    expect(manager.open()).toBe(true);
    root.webContents.emit("render-process-gone", {}, { reason: "crashed" });
    expect(manager.getWindow()).toBe(replacement);
  });

  it("permits a retry after failed root creation and ignores late failures from an older root", async () => {
    const broken = createMockWindow(70);
    const delayed = createMockWindow(71);
    const current = createMockWindow(72);
    let rejectLoad!: (reason: Error) => void;
    delayed.loadURL.mockImplementationOnce(() => new Promise<void>((_, reject) => {
      rejectLoad = reject;
    }));
    const queue = [broken, delayed, current];
    const manager = new KakaoSecurityCenterWindowManager({
      createWindow: () => {
        const win = queue.shift()!;
        manager.claimCreatedWindow(win as unknown as BrowserWindow);
        if (win === broken) throw new Error("window initialization failed");
        return win as unknown as BrowserWindow;
      },
    });
    expect(manager.open()).toBe(false);
    expect(broken.destroyed).toBe(true);
    expect(manager.open()).toBe(true);
    delayed.destroy.mockImplementationOnce(() => undefined);
    manager.closeAll();
    expect(manager.open()).toBe(true);
    rejectLoad(new Error("old navigation failed"));
    await Promise.resolve();
    delayed.close();
    expect(manager.getWindow()).toBe(current);
    expect(current.destroy).not.toHaveBeenCalled();
  });

  it("disposes stale children before reopening even if the old closed event arrives late", () => {
    const original = createMockWindow(21);
    const popup = createMockWindow(22);
    const replacement = createMockWindow(23);
    const queue = [original, popup, replacement];
    const manager = new KakaoSecurityCenterWindowManager({
      createWindow: () => queue.shift() as unknown as BrowserWindow,
    });
    manager.open();
    const open = original.openHandler?.({ url: "about:blank" } as HandlerDetails);
    if (open?.action !== "allow" || !open.createWindow) throw new Error("Missing popup");
    open.createWindow({});
    original.destroyed = true;
    manager.open();
    original.emit("closed");
    expect(popup.destroyed).toBe(true);
    expect(manager.findByWebContentsId(popup.webContents.id)).toBeNull();
    expect(manager.getWindow()).toBe(replacement);
  });

  it("rolls back a partially created popup without discarding the root or claiming unrelated windows", () => {
    const root = createMockWindow(24);
    const broken = createMockWindow(25);
    const unrelated = createMockWindow(26);
    const retry = createMockWindow(27);
    const queue = [root, broken, retry];
    let claimedUnrelated = false;
    const manager = new KakaoSecurityCenterWindowManager({
      createWindow: () => {
        const win = queue.shift()!;
        manager.claimCreatedWindow(win as unknown as BrowserWindow);
        if (win === broken) {
          claimedUnrelated = manager.claimCreatedWindow(unrelated as unknown as BrowserWindow);
          throw new Error("native initialization failed");
        }
        return win as unknown as BrowserWindow;
      },
    });
    manager.open();
    const open = root.openHandler?.({ url: "about:blank" } as HandlerDetails);
    if (open?.action !== "allow" || !open.createWindow) throw new Error("Missing popup");
    expect(() => open.createWindow?.({})).toThrow("native initialization failed");
    expect(broken.destroyed).toBe(true);
    expect(manager.findByWebContentsId(broken.webContents.id)).toBeNull();
    expect(claimedUnrelated).toBe(false);
    expect(manager.getWindow()).toBe(root);
    expect(open.createWindow({})).toBe(retry.webContents);
    manager.closeAll();
    expect(unrelated.destroyed).toBe(false);
  });

  it("does not reclaim a popup if its root closes during popup construction", () => {
    const root = createMockWindow(28);
    const popup = createMockWindow(29);
    const queue = [root, popup];
    const manager = new KakaoSecurityCenterWindowManager({
      createWindow: () => {
        const win = queue.shift()!;
        if (win === popup) root.close();
        return win as unknown as BrowserWindow;
      },
    });
    manager.open();
    const open = root.openHandler?.({ url: "about:blank" } as HandlerDetails);
    if (open?.action !== "allow" || !open.createWindow) throw new Error("Missing popup");
    expect(() => open.createWindow?.({})).toThrow("opener closed");
    expect(popup.destroyed).toBe(true);
    expect(popup.show).not.toHaveBeenCalled();
    expect(manager.findByWebContentsId(popup.webContents.id)).toBeNull();
  });

  it("creates popups synchronously via createWindow handler, preserves opener options, and rejects external windows", () => {
    const rootWin = createMockWindow(30);
    const createdPopups: MockWindow[] = [];
    const createdOptions: BrowserWindowConstructorOptions[] = [];
    let nextId = 31;
    let throwNextCreate = false;

    const manager = new KakaoSecurityCenterWindowManager({
      icon: "/tmp/icon.ico",
      createWindow: (opts) => {
        if (createdOptions.length === 0) {
          createdOptions.push(opts);
          return rootWin as unknown as BrowserWindow;
        }
        if (throwNextCreate) {
          throwNextCreate = false;
          throw new Error("popup creation failed");
        }
        createdOptions.push(opts);
        const popup = createMockWindow(nextId++);
        createdPopups.push(popup);
        // Simulate Electron 40 browser-window-created without getWebPreferences().
        expect(manager.claimCreatedWindow(popup as unknown as BrowserWindow)).toBe(true);
        return popup as unknown as BrowserWindow;
      },
    });
    manager.open();

    expect(
      rootWin.openHandler?.({ url: "file:///etc/passwd", features: "" } as HandlerDetails),
    ).toEqual({ action: "deny" });
    expect(
      rootWin.openHandler?.({ url: "javascript:alert(1)", features: "" } as HandlerDetails),
    ).toEqual({ action: "deny" });
    expect(
      rootWin.openHandler?.({ url: "ftp://example.com", features: "" } as HandlerDetails),
    ).toEqual({ action: "deny" });

    // Explicit size popup (e.g. KakaoTalk certification popup) preserves opener options and clears preload.
    const certPopupResponse = rootWin.openHandler?.({
      url: "https://identification.kakaogames.com/cert/kakao/init?foo=1",
      features: "width=440,height=650",
    } as HandlerDetails);
    expect(certPopupResponse).toMatchObject({
      action: "allow",
      createWindow: expect.any(Function),
    });

    const openerMarker = { openerWindowId: 30 };
    const certOptions = {
      width: 440,
      height: 650,
      minWidth: 640,
      minHeight: 480,
      openerToken: openerMarker,
      webPreferences: {
        openerId: 130,
        sandbox: false,
        webSecurity: false,
        allowRunningInsecureContent: true,
        preload: "/app/dist-electron/kakao/preload.js",
        additionalArguments: ["--custom"],
      },
    } as unknown as BrowserWindowConstructorOptions;

    if (certPopupResponse?.action !== "allow" || !certPopupResponse.createWindow) {
      throw new Error("Expected allow response with createWindow handler");
    }
    const certWebContents = certPopupResponse.createWindow(certOptions);
    const certPopup = createdPopups[0];
    expect(certWebContents).toBe(certPopup.webContents);
    expect(createdOptions[1]).toMatchObject({
      width: 440,
      height: 650,
      minWidth: 360,
      minHeight: 360,
      autoHideMenuBar: true,
      show: true,
      icon: "/tmp/icon.ico",
      openerToken: openerMarker,
      webPreferences: {
        openerId: 130,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        partition: KAKAO_PARTITION,
        additionalArguments: ["--custom", SECURITY_CENTER_WINDOW_ARG],
      },
    });
    expect(createdOptions[1].webPreferences?.preload).toBeUndefined();
    expect(certPopup.show).toHaveBeenCalledOnce();
    expect(certPopup.focus).toHaveBeenCalledOnce();
    expect(certPopup.moveTop).toHaveBeenCalledOnce();
    expect(manager.owns(certPopup as unknown as BrowserWindow)).toBe(true);
    expect(manager.ownsId(certPopup.id)).toBe(true);

    // Popups without explicit size use default 1024x720 dimensions.
    const defaultSizedResponse = rootWin.openHandler?.({
      url: "https://security-center.kakaogames.com/verify",
      features: "",
    } as HandlerDetails);
    if (defaultSizedResponse?.action !== "allow" || !defaultSizedResponse.createWindow) {
      throw new Error("Expected allow response with createWindow handler");
    }
    defaultSizedResponse.createWindow({
      webPreferences: { additionalArguments: [SECURITY_CENTER_WINDOW_ARG] },
    });
    expect(createdOptions[2]).toMatchObject({
      width: 1024,
      height: 720,
      minWidth: 360,
      minHeight: 360,
    });
    expect(createdOptions[2].webPreferences?.additionalArguments).toEqual([
      SECURITY_CENTER_WINDOW_ARG,
    ]);

    const aboutBlankPopupResponse = rootWin.openHandler?.({
      url: "about:blank",
      features: "",
    } as HandlerDetails);
    if (aboutBlankPopupResponse?.action !== "allow" || !aboutBlankPopupResponse.createWindow) {
      throw new Error("Expected allow response with createWindow handler");
    }
    aboutBlankPopupResponse.createWindow({});
    expect(createdOptions[3]).toMatchObject({
      width: 1024,
      height: 720,
      minWidth: 360,
      minHeight: 360,
    });

    const emptyUrlPopupResponse = rootWin.openHandler?.({
      url: "",
      features: "",
    } as HandlerDetails);
    if (emptyUrlPopupResponse?.action !== "allow" || !emptyUrlPopupResponse.createWindow) {
      throw new Error("Expected allow response with createWindow handler");
    }
    emptyUrlPopupResponse.createWindow({});
    expect(createdOptions[4]).toMatchObject({
      width: 1024,
      height: 720,
      minWidth: 360,
      minHeight: 360,
    });

    // Nested popup opened from a popup also uses createWindow and gets claimed, shown, and wired.
    const nestedResponse = certPopup.openHandler?.({
      url: "https://identification.kakaogames.com/cert/kakao/step2",
      features: "width=400,height=500",
    } as HandlerDetails);
    if (nestedResponse?.action !== "allow" || !nestedResponse.createWindow) {
      throw new Error("Expected nested allow response with createWindow handler");
    }
    const nestedWebContents = nestedResponse.createWindow({ width: 400, height: 500 });
    const nestedPopup = createdPopups[4];
    expect(nestedWebContents).toBe(nestedPopup.webContents);
    expect(manager.owns(nestedPopup as unknown as BrowserWindow)).toBe(true);
    expect(nestedPopup.show).toHaveBeenCalledOnce();
    expect(nestedPopup.focus).toHaveBeenCalledOnce();
    expect(nestedPopup.moveTop).toHaveBeenCalledOnce();
    expect(nestedPopup.webContents.setWindowOpenHandler).toHaveBeenCalledOnce();

    // External automation windows are never claimed.
    const automationPopup = createMockWindow(99);
    expect(manager.claimCreatedWindow(automationPopup as unknown as BrowserWindow)).toBe(false);
    expect(manager.owns(automationPopup as unknown as BrowserWindow)).toBe(false);

    // The pending claim is cleared even when popup creation throws.
    throwNextCreate = true;
    const throwingResponse = rootWin.openHandler?.({
      url: "https://security-center.kakaogames.com/fail",
      features: "",
    } as HandlerDetails);
    if (throwingResponse?.action !== "allow" || !throwingResponse.createWindow) {
      throw new Error("Expected allow response with createWindow handler");
    }
    const throwingCreateWindow = throwingResponse.createWindow;
    expect(() => throwingCreateWindow({})).toThrow("popup creation failed");
    const afterThrowExternal = createMockWindow(100);
    expect(manager.claimCreatedWindow(afterThrowExternal as unknown as BrowserWindow)).toBe(false);
  });

  it.each(["root", "closeAll"])("revokes the full popup tree on %s closure", (mode) => {
    const rootWin = createMockWindow(40);
    const popup = createMockWindow(41);
    const nestedPopup = createMockWindow(42);
    const queue = [rootWin, popup, nestedPopup];
    const onStarterProtocol = vi.fn();
    const manager = new KakaoSecurityCenterWindowManager({
      createWindow: () => queue.shift() as unknown as BrowserWindow,
      onStarterProtocol,
    });
    manager.open();

    const firstResp = rootWin.openHandler?.({
      url: "https://security-center.kakaogames.com/popup",
      features: "",
    } as HandlerDetails);
    if (firstResp?.action !== "allow" || !firstResp.createWindow) {
      throw new Error("Expected allow response with createWindow handler");
    }
    firstResp.createWindow({});

    const nestedResp = popup.openHandler?.({
      url: "https://security-center.kakaogames.com/nested",
      features: "",
    } as HandlerDetails);
    if (nestedResp?.action !== "allow" || !nestedResp.createWindow) {
      throw new Error("Expected allow response with createWindow handler");
    }
    nestedResp.createWindow({});

    const stillOwned = vi.fn();
    nestedPopup.on("closed", () => {
      stillOwned(
        manager.findByWebContentsId(popup.webContents.id),
        manager.findByWebContentsId(rootWin.webContents.id),
      );
    });
    if (mode === "root") {
      rootWin.close();
    } else {
      popup.destroy.mockImplementationOnce(() => {
        throw new Error("already closing");
      });
      manager.closeAll();
      expect(rootWin.destroy).toHaveBeenCalledOnce();
      expect(popup.close).toHaveBeenCalledOnce();
    }
    expect(popup.destroy).toHaveBeenCalledOnce();
    expect(nestedPopup.destroy).toHaveBeenCalledOnce();
    expect(stillOwned).toHaveBeenCalledExactlyOnceWith(null, null);
    expect(manager.getWindow()).toBeNull();
    expect(rootWin.destroyed && popup.destroyed && nestedPopup.destroyed).toBe(true);
    expect(popup.openHandler?.({ url: "KakaogamesStarter://pcregisterV2" } as HandlerDetails))
      .toEqual({ action: "deny" });
    expect(onStarterProtocol).not.toHaveBeenCalled();
    expect(() => nestedResp.createWindow?.({})).toThrow("opener closed");
    manager.closeAll();
    expect(popup.destroy).toHaveBeenCalledOnce();
  });

  it("releases the launcher after the last security popup closes and restores once on game exit", async () => {
    const main = createMockWindow(60);
    main.show();
    Object.assign(main.webContents, { isDevToolsOpened: () => false, isLoading: () => false });
    const root = createMockWindow(61);
    const popup = createMockWindow(62);
    const recreate = vi.fn();
    const ui = new GameUi({
      current: () => main.destroyed ? null : main as unknown as BrowserWindow,
      quitting: () => false,
      canRelease: () => root.destroyed && popup.destroyed,
      recreate,
    });
    main.on("closed", () => ui.onClosed());
    const queue = [root, popup];
    const manager = new KakaoSecurityCenterWindowManager({
      createWindow: () => queue.shift() as unknown as BrowserWindow,
      onWindowClosed: () => ui.onBlockerCleared(),
    });
    manager.open();
    const response = root.openHandler?.({ url: "about:blank" } as HandlerDetails);
    if (response?.action !== "allow" || !response.createWindow) throw new Error("Missing popup");
    response.createWindow({});

    ui.onRunningChange(true);
    ui.release();
    expect(ui.sleeping).toBe(false);
    manager.closeAll();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(main.destroy).toHaveBeenCalledOnce();
    expect(ui.sleeping).toBe(true);
    ui.onRunningChange(false);
    expect(recreate).toHaveBeenCalledOnce();
    expect(ui.sleeping).toBe(false);
  });

  it("finds live windows by webContents id and routes starter protocol window.open calls to callback", () => {
    const rootWin = createMockWindow(50);
    const popup = createMockWindow(51);
    const queue = [rootWin, popup];
    const onStarterProtocol = vi.fn();
    const manager = new KakaoSecurityCenterWindowManager({
      createWindow: () => queue.shift() as unknown as BrowserWindow,
      onStarterProtocol,
    });

    manager.open();
    const popupResp = rootWin.openHandler?.({
      url: "https://security-center.kakaogames.com/pc/register",
      features: "",
    } as HandlerDetails);
    if (popupResp?.action !== "allow" || !popupResp.createWindow) {
      throw new Error("Expected allow response with createWindow handler");
    }
    popupResp.createWindow({});

    expect(manager.findByWebContentsId(rootWin.webContents.id)).toBe(rootWin);
    expect(manager.findByWebContentsId(popup.webContents.id)).toBe(popup);
    expect(manager.findByWebContentsId(9999)).toBeNull();

    const starterUrl = "KakaogamesStarter://pcregisterV2|live|PC|token|0";
    expect(
      rootWin.openHandler?.({ url: starterUrl, features: "" } as HandlerDetails),
    ).toEqual({ action: "deny" });
    expect(
      popup.openHandler?.({ url: starterUrl, features: "" } as HandlerDetails),
    ).toEqual({ action: "deny" });
    expect(onStarterProtocol).toHaveBeenNthCalledWith(1, rootWin, starterUrl);
    expect(onStarterProtocol).toHaveBeenNthCalledWith(2, popup, starterUrl);

    popup.destroyed = true;
    expect(manager.findByWebContentsId(popup.webContents.id)).toBeNull();
  });

  it("prevents InactiveWindowVisibilityHandler from hiding security center windows", async () => {
    const mainWin = createMockWindow(1);
    const securityWin = createMockWindow(2);
    const automationWin = createMockWindow(3);
    securityWin.visible = true;
    automationWin.visible = true;

    vi.mocked(BrowserWindow.getAllWindows).mockReturnValue(
      [mainWin, securityWin, automationWin] as unknown as BrowserWindow[],
    );

    const context = {
      mainWindow: mainWin,
      debugWindow: null,
      isForcedVisible: () => false,
      isSecurityCenterWindow: (id: number) => id === securityWin.id,
    } as unknown as AppContext;

    const event: ConfigChangeEvent = {
      type: EventType.CONFIG_CHANGE,
      payload: {
        key: "show_inactive_windows",
        oldValue: true,
        newValue: false,
      },
    };

    await InactiveWindowVisibilityHandler.handle(event, context);

    expect(securityWin.hide).not.toHaveBeenCalled();
    expect(automationWin.hide).toHaveBeenCalledOnce();
  });
});
