import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ConfigModule } from "./components/debug/modules";
import DebugConsole from "./components/DebugConsole";
import { DEFAULT_CONFIG } from "../shared/config";

type Files = { name: string; content: string }[];
const ACCOUNTS = { kakaoAccountId: "synthetic-kakao-id", gggAccountId: "synthetic-ggg-id" };
const saveReport = vi.fn<(files: Files) => Promise<boolean>>();
let root: Root;
let config: Record<string, unknown>;

const press = (text: string) => act(async () =>
  Array.from(document.querySelectorAll("button"))
    .find((button) => button.textContent?.includes(text))!.click());

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  config = { ...DEFAULT_CONFIG, ...ACCOUNTS, activeGame: "POE2" };
  saveReport.mockReset().mockResolvedValue(true);
  const log = { timestamp: 1, type: "main", content: "synthetic log", isError: false };
  vi.stubGlobal("electronAPI", new Proxy<Record<string, unknown>>({
    saveReport,
    getConfig: async () => config,
    getDebugHistory: async () => [log],
  }, {
    get: (target, name: string) => target[name] ??
      (name.startsWith("on") ? () => () => undefined : async () => undefined),
  }));
  Element.prototype.scrollIntoView ??= () => undefined;
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.querySelector("#root")!);
  await act(async () => root.render(<DebugConsole />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("exports the settings without account IDs and leaves the originals alone", () => {
  const [source] = ConfigModule.getExportSources({ currentConfig: config });
  const text = source.getFiles()[0].content;
  for (const [key, id] of Object.entries(ACCOUNTS)) {
    expect(text).not.toContain(id);
    expect(text).not.toContain(key);
    expect(config[key]).toBe(id);
  }
  const rest = { ...config };
  for (const key of Object.keys(ACCOUNTS)) delete rest[key];
  expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(rest)));
});

it("adds the settings to an export only when they are selected", async () => {
  await press("Export");
  await press("내보내기 (Download)");
  const files = () => saveReport.mock.lastCall![0];
  expect(files().length).toBeGreaterThan(0);
  expect(files().map(({ name }) => name)).not.toContain("raw_config.json");

  await press("Export");
  const row = Array.from(document.querySelectorAll<HTMLElement>("tbody tr"))
    .find((element) => element.textContent?.includes("RAW CONFIGS"))!;
  await act(async () => row.click());
  await press("내보내기 (Download)");
  expect(files().map(({ name }) => name)).toContain("raw_config.json");
  for (const id of Object.values(ACCOUNTS)) expect(JSON.stringify(files())).not.toContain(id);
});
