// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";

import { applyLsfgConfig } from "../utils/lsfg-config";

const state = vi.hoisted(() => ({ text: "", write: vi.fn() }));
vi.mock("../utils/wine", () => ({ isWineEnvironment: () => true }));
vi.mock("../utils/logger", () => ({ logger: { log() {}, error() {} } }));
vi.mock("node:fs", () => {
  const api = { existsSync: () => true, readdirSync: () => ["deck"] };
  return { ...api, default: api };
});
vi.mock("node:fs/promises", () => {
  const api = {
    readFile: async () => state.text, mkdir: async () => undefined,
    writeFile: async (_file: string, text: string) => { state.write(text); state.text = text; },
  };
  return { ...api, default: api };
});
beforeEach(() => state.write.mockClear());

it("edits only its own block", async () => {
  state.text = 'version = 1\n\n[[game]]\nexe = "mine.exe"\n';
  expect((await applyLsfgConfig(true, 3)).ok).toBe(true);
  expect(state.text).toContain("multiplier = 3");
  expect((await applyLsfgConfig(false, 3)).ok).toBe(true);
  expect(state.text).toBe('version = 1\n\n[[game]]\nexe = "mine.exe"\n');
});

it("leaves the file alone when a marker is missing", async () => {
  state.text = "version = 1\n";
  await applyLsfgConfig(true, 2);
  const lines = state.text.split("\n");
  const begin = lines.findIndex((line) => line.startsWith("#"));
  const end = lines.findLastIndex((line) => line.startsWith("#"));
  expect(end).toBeGreaterThan(begin);
  state.write.mockClear();
  for (const missing of [begin, end]) {
    state.text = [...lines.filter((_, index) => index !== missing), 'user = "keep"'].join("\n");
    const before = state.text;
    const result = await applyLsfgConfig(false, 2);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("손상");
    expect(state.text).toBe(before);
  }
  expect(state.write).not.toHaveBeenCalled();
});
