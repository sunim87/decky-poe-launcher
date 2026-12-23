// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";

import { ensureOfficialStarter, pcStarterHash } from "../game/official-starter";

const m = vi.hoisted(() => ({
  lstat: vi.fn(), mkdtemp: vi.fn(), writeFile: vi.fn(), rm: vi.fn(),
  readFile: vi.fn(), fetch: vi.fn(), run: vi.fn(), stopped: vi.fn(),
}));
vi.mock("node:fs/promises", () => m);
vi.mock("node:crypto", () => ({
  createHash: () => ({ update: (value: Buffer) => ({ digest: () => value.toString() }) }),
}));
const setup = () => ensureOfficialStarter("temp", m.stopped, m.fetch, m.run);
const installed = { isFile: () => true, size: 100 };
beforeEach(() => {
  vi.resetAllMocks();
  m.lstat.mockRejectedValue({ code: "ENOENT" });
  m.fetch.mockResolvedValue(Buffer.from("a9face16b2882b41c61c76f3613da35a043821fc9d0c9a39388cccf64936b9c0"));
  m.mkdtemp.mockResolvedValue("unique");
  m.readFile.mockResolvedValue(Buffer.from(pcStarterHash));
  m.rm.mockResolvedValue(undefined);
});
it("installs once and skips even the process check on subsequent starts", async () => {
  expect(await setup()).toBe("installed");
  expect(m.rm).toHaveBeenCalledOnce();
  m.lstat.mockResolvedValue(installed);
  expect(await setup()).toBe("present");
  expect(m.fetch).toHaveBeenCalledOnce();
  expect(m.run).toHaveBeenCalledOnce();
  expect(m.stopped).toHaveBeenCalledTimes(2);
});
it("never executes a changed installer", async () => {
  m.fetch.mockResolvedValue(Buffer.from("other"));
  await expect(setup()).rejects.toThrow("checksum");
  expect(m.run).not.toHaveBeenCalled();
});
it("leaves a parallel installation intact", async () => {
  m.lstat.mockRejectedValueOnce({ code: "ENOENT" }).mockResolvedValue(installed);
  expect(await setup()).toBe("present");
  expect(m.run).not.toHaveBeenCalled();
});
it("stops if the game starts during download", async () => {
  m.stopped.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("busy"));
  await expect(setup()).rejects.toThrow("busy");
  expect(m.run).not.toHaveBeenCalled();
  expect(m.rm).toHaveBeenCalledOnce();
});
it("cleans up failed installs and allows another start", async () => {
  m.run.mockRejectedValueOnce(new Error("failed"));
  await expect(setup()).rejects.toThrow("failed");
  expect(m.rm).toHaveBeenCalledOnce();
  expect(await setup()).toBe("installed");
});
