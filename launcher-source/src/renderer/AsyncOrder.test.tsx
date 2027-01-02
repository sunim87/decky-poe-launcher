import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { LogModule } from "./components/debug/modules";
import DebugConsole from "./components/DebugConsole";
import FatalErrorModal from "./components/modals/FatalErrorModal";
import NewsDashboard from "./components/news/NewsDashboard";
import NewsItem from "./components/news/NewsItem";
import ThemeRevalidator from "./components/ThemeRevalidator";

import type { NewsItem as Item } from "../shared/types";

vi.mock("./utils/theme", () => ({
  extractThemeColors: async (asset: string) => ({ text: asset, accent: "", footer: "" }),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const post = (id: string, title = id): Item => ({
  id, title, link: "https://www.pathofexile.com/" + id, date: "", type: "notice", isNew: false,
} as Item);

let root: Root;
const api = (methods: Record<string, unknown>) =>
  vi.stubGlobal("electronAPI", new Proxy(methods, {
    get: (target, name: string) => target[name] ??
      (name.startsWith("on") ? () => () => undefined : async () => undefined),
  }));
const text = () => document.body.textContent ?? "";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.scrollIntoView ??= () => undefined;
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.querySelector("#root")!);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("shows the newest content when a post is reopened before the first answer", async () => {
  const answers = [deferred<string>(), deferred<string>()];
  let call = 0;
  api({ getNewsContentCache: async () => null, getNewsContent: () => answers[call++].promise });
  await act(async () => root.render(<NewsItem item={post("a")} openMode="inline" onRead={vi.fn()} />));
  const toggle = () => act(async () => document.querySelector<HTMLElement>(".news-item-header")!.click());
  await toggle();
  await toggle();
  await toggle();
  await act(async () => answers[1].resolve("<p>newest</p>"));
  await act(async () => answers[0].resolve("<p>outdated</p>"));
  expect(text()).toContain("newest");
  expect(text()).not.toContain("outdated");
});

it("keeps live news when an older cache read finishes later", async () => {
  let updated = () => undefined as void;
  const slow = deferred<Item[]>();
  let reading = false;
  const live = deferred<Item[]>();
  api({
    getNews: (_game: string, _service: string, category: string) =>
      category === "notice" ? live.promise : Promise.resolve([]),
    getNewsCache: (_game: string, _service: string, category: string) =>
      category === "notice" && reading ? slow.promise : Promise.resolve([]),
    onNewsUpdated: (callback: () => void) => { updated = callback; return () => undefined; },
  });
  await act(async () => root.render(<NewsDashboard activeGame="POE2" serviceChannel="GGG" openMode="inline" />));
  reading = true;
  await act(async () => updated());
  await act(async () => live.resolve([post("live")]));
  expect(text()).toContain("live");
  await act(async () => slow.resolve([post("cached")]));
  // Other lists may still use the cache. The list with live data keeps it.
  expect(text()).toContain("live");
});

it("keeps both games' theme colors when they finish together", async () => {
  let saved: Record<string, { text: string }> = {};
  api({
    getFileHash: async (asset: string) => asset,
    getConfig: async () => ({ themeCache: { ...saved } }),
    setConfig: async (_key: string, value: typeof saved) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      saved = value;
    },
  });
  await act(async () => root.render(<ThemeRevalidator />));
  const send = (game: string, assetPath: string) => window.dispatchEvent(
    new CustomEvent("REVALIDATE_THEME_COLORS", { detail: { game, assetPath } }));
  await act(async () => {
    send("POE1", "one");
    send("POE2", "old");
    send("POE2", "two");
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
  expect(saved.POE1.text).toBe("one");
  expect(saved.POE2.text).toBe("two");
});

it("keeps one log listener and every log received while history loads", async () => {
  const listeners = new Set<(log: unknown) => void>();
  const histories: ReturnType<typeof deferred<unknown[]>>[] = [];
  const log = (content: string, timestamp: number) => ({ type: "main", content, timestamp, isError: false });
  api({
    getConfig: async () => ({}),
    getDebugHistory: () => { const next = deferred<unknown[]>(); histories.push(next); return next.promise; },
    onDebugLog: (listener: (log: unknown) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  await act(async () => root.render(<DebugConsole key="first" />));
  await act(async () => root.render(<DebugConsole key="second" />));
  expect(listeners.size).toBe(1);
  await act(async () => histories[0].resolve([log("closed", 1)]));
  expect(listeners.size).toBe(1);
  expect(text()).not.toContain("closed");
  await act(async () => listeners.forEach((listener) => listener(log("during", 3))));
  await act(async () => histories[1].resolve([log("before", 2)]));
  await act(async () => listeners.forEach((listener) => listener(log("after", 4))));
  for (const content of ["before", "during", "after"]) expect(text()).toContain(content);
  await act(async () => root.render(null));
  expect(listeners.size).toBe(0);
});

const SECRETS = ["synthetic@example.com", "C:\\Users\\synthetic-name\\file", "synthetic-token-value-0123456789"];
const PRIVATE = `mail ${SECRETS[0]}\nat run (${SECRETS[1]})\ntoken=${SECRETS[2]}\nTypeError: boom`;

it("copies the same masked error that it shows", async () => {
  const writeText = vi.fn(async (_text: string) => undefined);
  api({});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  await act(async () => root.render(<FatalErrorModal type="fatal" errorDetails={PRIVATE} errorSummary={"파일: " + SECRETS[1]} />));
  await act(async () => Array.from(document.querySelectorAll("button"))
    .find((button) => button.textContent?.includes("보고서 복사"))!.click());
  const copied = writeText.mock.calls[0][0];
  expect(copied).toContain("TypeError: boom");
  for (const secret of SECRETS) expect(copied).not.toContain(secret);
  for (const secret of [SECRETS[0], SECRETS[2]]) expect(text()).not.toContain(secret);
});

it("masks exported logs", () => {
  const entry = { type: "main", content: PRIVATE, timestamp: 1, isError: true };
  const sources = LogModule.getExportSources({ logState: { all: [entry], byType: { main: [entry] } } } as never);
  for (const source of sources) {
    const [{ content }] = source.getFiles();
    expect(content).toContain("TypeError: boom");
    for (const secret of SECRETS) expect(content).not.toContain(secret);
  }
});
