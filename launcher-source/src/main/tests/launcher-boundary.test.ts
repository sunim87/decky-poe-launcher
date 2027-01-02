// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_CONFIG } from "../../shared/config";
import { isConfigKey, isConfigValue } from "../../shared/config-validation";
import { launcherIpc, lockLauncherWindow } from "../ipc/launcher-document";
import { hashCandidates, themeAssetPath } from "../security/asset-path";
import {
  checkPatchRedirect,
  externalUrl,
  isLoginPopupUrl,
  isNewsUrl,
  isStarterOrigin,
  patchUrl,
} from "../security/url-policy";

import type { BrowserWindow } from "electron";

const registered = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: (...args: unknown[]) => unknown) => registered.set(channel, listener),
    on: (channel: string, listener: (...args: unknown[]) => unknown) => registered.set(channel, listener),
  },
}));

const dist = path.resolve("synthetic launcher/dist");
const page = pathToFileURL(path.join(dist, "index.html")).href;

function fakeWindow(url: string) {
  const handlers = new Map<string, (...args: unknown[]) => void>();
  let open: (details: { url: string }) => unknown = () => undefined;
  const mainFrame = { url };
  const webContents = {
    id: 7, mainFrame, isDestroyed: () => false,
    on: (name: string, handler: (...args: unknown[]) => void) => handlers.set(name, handler),
    setWindowOpenHandler: (handler: typeof open) => { open = handler; },
  };
  const win = { webContents, isDestroyed: () => false } as unknown as BrowserWindow;
  return {
    win, handlers, mainFrame,
    open: (target: string) => open({ url: target }),
    event: { sender: webContents, senderFrame: mainFrame },
  };
}

beforeEach(() => {
  registered.clear();
  process.env.DIST = dist;
  delete process.env.VITE_DEV_SERVER_URL;
});

describe("launcher IPC", () => {
  it("answers only the main frame of the launcher's own page", async () => {
    const launcher = fakeWindow(page + "?resume=1#debug");
    const other = fakeWindow(page);
    const change = vi.fn(() => "changed");
    const ipc = launcherIpc(() => [launcher.win, null]);
    ipc.handle("change", change);
    ipc.on("notify", change);

    expect(registered.get("change")!(launcher.event, 1)).toBe("changed");
    registered.get("notify")!(launcher.event, 2);
    expect(change).toHaveBeenCalledTimes(2);

    const away = fakeWindow("https://example.com/");
    const rejected = [
      other.event,
      { ...launcher.event, senderFrame: { url: page } },
      { ...launcher.event, senderFrame: null },
    ];
    for (const event of rejected) {
      expect(() => registered.get("change")!(event)).toThrow("런처 화면");
      registered.get("notify")!(event);
    }
    launcherIpc(() => [away.win]).handle("away", change);
    expect(() => registered.get("away")!(away.event)).toThrow("런처 화면");
    expect(change).toHaveBeenCalledTimes(2);
  });

  it("guards every privileged channel in main.ts", () => {
    const source = fs.readFileSync(path.resolve("src/main/main.ts"), "utf8");
    const open = [...source.matchAll(/ipcMain\.(?:handle|on)\(\s*"([^"]+)"/g)].map((match) => match[1]);
    // Login pages own these. Each one checks the current login attempt.
    expect(open.filter((name) => !/^(?:kakao|automation):/.test(name)).sort()).toEqual([
      "account:get-trigger-context", "account:manual-login-complete", "account:update-timeout",
      "config:get-sync", "debug-log:send", "env:is-steamdeck", "window-visibility-request",
    ]);
    const shared = [...source.matchAll(/consoleIpc\.(?:handle|on)\(\s*"([^"]+)"/g)].map((match) => match[1]);
    expect(shared.sort()).toEqual([
      "app:relaunch", "config:delete", "config:get", "config:is-forced", "config:set",
      "debug:get-history", "report:save", "window-close", "window-minimize",
    ]);
  });

  it("keeps launcher windows on their own page", () => {
    const launcher = fakeWindow(page);
    const browser = vi.fn();
    lockLauncherWindow(launcher.win, browser);
    const go = (name: string, url: string) => {
      const preventDefault = vi.fn();
      launcher.handlers.get(name)!({ preventDefault }, url);
      return preventDefault.mock.calls.length === 1;
    };
    expect(go("will-navigate", page + "#debug")).toBe(false);
    expect(browser).not.toHaveBeenCalled();
    expect(go("will-navigate", "https://example.com/")).toBe(true);
    expect(go("will-navigate", pathToFileURL(path.resolve("other.html")).href)).toBe(true);
    expect(go("will-redirect", "https://example.com/")).toBe(true);
    expect(launcher.open("https://example.com/post")).toEqual({ action: "deny" });
    expect(browser).toHaveBeenLastCalledWith("https://example.com/post");
  });
});

describe("URL policies", () => {
  it("opens only ordinary web links in the browser", () => {
    expect(externalUrl("https://example.com/a?b=1#c")).toBe("https://example.com/a?b=1#c");
    expect(externalUrl("http://example.com/")).toBe("http://example.com/");
    for (const url of ["file:///C:/a.exe", "javascript:void(0)", "steam://run/1", "https://u:p@example.com/", "", 5, "https://e.com/" + "a".repeat(9000)])
      expect(externalUrl(url)).toBeUndefined();
  });

  it("allows login popups over HTTPS, including blank ones", () => {
    for (const url of ["", "about:blank", "https://accounts.kakao.com/login", "https://verify.example.com/"])
      expect(isLoginPopupUrl(url)).toBe(true);
    for (const url of ["http://accounts.kakao.com/", "file:///C:/a.html", "data:text/html,a", "https://a.com:8443/"])
      expect(isLoginPopupUrl(url)).toBe(false);
  });

  it("accepts starter links only from Kakao pages", () => {
    for (const origin of ["https://pubsvc.kakaogames.com", "https://security-center.kakaogames.com", "https://logins.daum.net"])
      expect(isStarterOrigin(origin)).toBe(true);
    for (const origin of [undefined, "null", "", "https://example.com", "http://pubsvc.kakaogames.com", "https://kakaogames.com.example.com"])
      expect(isStarterOrigin(origin)).toBe(false);
  });

  it("downloads patches from the official networks over HTTPS", () => {
    for (const host of ["patch.poe2.kakaogames.com", "poe.gdn.gamecdn.net", "patch.poecdn.com", "patch-poe2.poecdn.com", "patch.pathofexile.com"])
      expect(patchUrl(`http://${host}/patch/1.2.3/`)).toBe(`https://${host}/patch/1.2.3/`);
    for (const url of ["https://example.com/patch/1.2.3/", "https://poecdn.com.example.com/", "https://notpoecdn.com/", "https://patch.poecdn.com:444/", "ftp://patch.poecdn.com/", null])
      expect(patchUrl(url)).toBeUndefined();
    expect(() => checkPatchRedirect({ protocol: "https:", href: "https://patch.poecdn.com/a" })).not.toThrow();
    for (const href of ["http://patch.poecdn.com/a", "https://example.com/a"])
      expect(() => checkPatchRedirect({ protocol: new URL(href).protocol, href })).toThrow();
  });

  it("accepts other HTTPS news hosts only from a published list", () => {
    expect(isNewsUrl("https://poe.kakaogames.com/forum/view-thread/1", false)).toBe(true);
    expect(isNewsUrl("https://example.com/a.md", false)).toBe(false);
    expect(isNewsUrl("https://example.com/a.md", true)).toBe(true);
    expect(isNewsUrl("http://example.com/a.md", true)).toBe(false);
  });
});

describe("theme assets", () => {
  const themes = path.resolve("synthetic/themes");
  it("resolves installed and bundled images inside their folders", () => {
    expect(themeAssetPath("asset://poe2/default/bg%20a.webp", themes)).toBe(path.join(themes, "poe2/default/bg a.webp"));
    expect(hashCandidates("./assets/bg.webp", themes, [dist])).toEqual([path.join(dist, "assets/bg.webp")]);
    expect(hashCandidates(pathToFileURL(path.join(dist, "assets/bg.webp")).href, themes, [dist, dist]))
      .toEqual([path.join(dist, "assets/bg.webp")]);
  });
  it("rejects anything outside", () => {
    for (const url of ["asset://poe2/..%2f..%2fconfig.json", "asset://poe2/%2e%2e%5cconfig.json", "asset://poe2/%zz", "https://poe2/a"])
      expect(themeAssetPath(url, themes)).toBeUndefined();
    for (const raw of ["../config.json", "C:\\synthetic\\config.json", pathToFileURL(path.resolve("config.json")).href, "", "https://example.com/a"])
      expect(hashCandidates(raw, themes, [dist])).toEqual([]);
  });
});

describe("settings from the launcher UI", () => {
  it("accepts every default value and the values the UI can send", () => {
    for (const [key, value] of Object.entries(DEFAULT_CONFIG)) {
      expect(isConfigKey(key), key).toBe(true);
      expect(isConfigValue(key, value), key).toBe(true);
    }
    const theme = { text: "#fff", accent: "#fff", footer: "#000", hash: "", assetPath: "asset://poe1/a.webp" };
    for (const [key, value] of [
      ["frameGenerationMode", "mako"], ["fontScaleNoto", 50], ["themeCache", { POE1: theme }],
      ["appliedFonts", { GGG: "DEFAULT" }], ["activeGame", "POE2"],
      ["remoteThemeSettings", { autoApply: false, selectedThemes: { POE1: "default" }, lastSync: 1 }],
      ["knownGameVersions", { a: { version: "1", webRoot: "", timestamp: 1 } }],
    ] as const) expect(isConfigValue(key, value), key).toBe(true);
  });
  it("rejects unknown keys, wrong types and values out of range", () => {
    for (const key of ["__proto__", "constructor", "unknown", "", 1, "gameInstallPaths.GGG"])
      expect(isConfigKey(key)).toBe(false);
    for (const [key, value] of [
      ["activeGame", "POE3"], ["autoLaunch", "true"], ["fontScaleNoto", 151], ["fontScaleNoto", NaN],
      ["themeCache", []], ["themeCache", { POE1: { text: 1 } }], ["gameInstallPaths", { GGG: { POE1: 1 } }],
      ["patchReservations", [{ id: "a" }]], ["closeAction", null], ["launcherVersion", {}],
    ] as const) expect(isConfigValue(key, value), key).toBe(false);
  });
});

it("defines the same build constants for tests and builds", () => {
  const names = (file: string) => [...new Set(
    [...fs.readFileSync(path.resolve(file), "utf8").matchAll(/^\s+(__[A-Z_]+__):/gm)].map((match) => match[1]),
  )].sort();
  expect(names("vitest.config.ts")).toEqual(names("vite.config.mts"));
  const { scripts } = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8"));
  for (const command of Object.values<string>(scripts))
    for (const [, file] of command.matchAll(/\bnode (\S+\.[cm]?js)\b/g))
      expect(fs.existsSync(path.resolve(file)), file).toBe(true);
});
