import { describe, expect, it, vi } from "vitest";

import { commandFile } from "./proc-command-fixture";
import { getProcessesInfo } from "../utils/process";

vi.mock("../utils/wine", () => ({ isWineEnvironment: () => true }));
vi.mock("../utils/logger", () => ({ logger: { warn: vi.fn() } }));
vi.mock("../utils/powershell", () => ({ PowerShellManager: {} }));
const scan = vi.hoisted(() => ({
  list: vi.fn(async () => ["10", "11", "12", "13"]),
  open: vi.fn<() => Promise<ReturnType<typeof commandFile>>>(),
}));
vi.mock("node:fs/promises", () => ({
  readdir: scan.list,
  open: async (file: string) => {
    if (file.includes("\\16\\") || file.includes("\\17\\")) return scan.open();
    if (file.includes("\\15\\"))
      throw Object.assign(new Error("PID unavailable"), { code: "EIO" });
    if (file.includes("\\14\\"))
      throw Object.assign(new Error("PID gone"), { code: "ENOENT" });
    if (file.includes("\\10\\"))
      return commandFile("C:\\windows\\system32\\steam.exe\0C:\\Game\\PathOfExile_KG.exe\0");
    if (file.includes("\\11\\"))
      return commandFile("C:\\Game\\PathOfExile_KG.exe\0--kakao\0");
    if (file.includes("\\13\\"))
      return commandFile('"/proton/files/bin/wine64"\0"C:\\Path of Exile 2\\PathOfExile_KG.exe"\0--kakao\0');
    return commandFile("/proton/files/bin/wine64-preloader\0C:\\Game\\PathOfExile_KG.exe\0");
  },
}));

describe("Wine game process identity", () => {
  const game = "pathofexile_kg.exe";
  const path = "C:\\Game\\PathOfExile_KG.exe";

  it("does not rescan all PIDs for a known client reporting just its basename", async () => {
    scan.open.mockResolvedValueOnce(commandFile(game + "\0"));
    scan.list.mockClear();
    const current = await getProcessesInfo([game], [{ name: game, path, pid: 16 }]);
    expect(current).toEqual([{ name: game, path: game, pid: 16 }]);
    expect(scan.list).not.toHaveBeenCalled();
  });

  it("polls a known client once without scanning other PIDs or reading all launch arguments", async () => {
    const file = commandFile(path + "\0" + "x".repeat(70000));
    const read = vi.spyOn(file, "read");
    const close = vi.spyOn(file, "close");
    scan.open.mockResolvedValueOnce(file);
    scan.list.mockClear();
    const previous = [{ name: game, path, pid: 16 }];
    expect(await getProcessesInfo([game], previous)).toEqual(previous);
    expect(scan.list).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0][0].length).toBeLessThanOrEqual(4096);
    expect(read.mock.calls[0][0].every((byte) => byte === 0)).toBe(true);
    expect(close).toHaveBeenCalledOnce();
  });

  it("shares the small buffer within a scan and never reuses stale bytes", async () => {
    const first = commandFile("/wine64\0" + path + "\0" + "x".repeat(5000));
    const second = commandFile("/wine64\0");
    const a = vi.spyOn(first, "read");
    const b = vi.spyOn(second, "read");
    scan.list.mockResolvedValueOnce(["16", "17"]);
    scan.open.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    expect(await getProcessesInfo([game])).toEqual([{ name: game, path, pid: 16 }]);
    expect(a).toHaveBeenCalledOnce();
    expect(b.mock.calls[0][0]).toBe(a.mock.calls[0][0]);
  });

  it("recognizes a split UTF-8 path behind a Wine preloader even without a final NUL", async () => {
    const longPath = "Z:\\게임\\" + "가나다\\".repeat(700) + game;
    const command = '"/usr/bin/wine64-preloader"\0"' + longPath + '"';
    scan.list.mockResolvedValueOnce(["16"]);
    scan.open.mockResolvedValueOnce(commandFile(command, 97));
    expect(await getProcessesInfo([game])).toEqual([{ name: game, path: longPath, pid: 16 }]);
  });

  it("closes an interrupted read and never treats a partial filename as a client", async () => {
    const file = commandFile(path + ".other\0", path.length);
    const close = vi.spyOn(file, "close");
    const read = file.read;
    vi.spyOn(file, "read").mockImplementationOnce(read).mockRejectedValueOnce(new Error("I/O failure"));
    scan.list.mockResolvedValueOnce(["16"]);
    scan.open.mockResolvedValueOnce(file);
    expect(await getProcessesInfo([game])).toEqual([]);
    expect(close).toHaveBeenCalledOnce();
  });

  it("bounds unterminated proc data and continues to the next client", async () => {
    const malformed = commandFile("x".repeat(512 * 1024));
    const read = vi.spyOn(malformed, "read");
    const close = vi.spyOn(malformed, "close");
    scan.list.mockResolvedValueOnce(["16", "17"]);
    scan.open.mockResolvedValueOnce(malformed).mockResolvedValueOnce(commandFile(path + "\0"));
    expect(await getProcessesInfo([game])).toEqual([{ name: game, path, pid: 17 }]);
    expect(read.mock.calls.at(-1)?.[0].length).toBe(256 * 1024);
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps overlapping process scans independent", async () => {
    const first = commandFile("/wine\0" + path + "\0", 3);
    const second = commandFile("/wine64\0other.exe\0", 3);
    const a = vi.spyOn(first, "read");
    const b = vi.spyOn(second, "read");
    scan.list.mockResolvedValueOnce(["16"]).mockResolvedValueOnce(["17"]);
    scan.open.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    expect(await Promise.all([getProcessesInfo([game]), getProcessesInfo([game])]))
      .toEqual([[{ name: game, path, pid: 16 }], []]);
    expect(a.mock.calls[0][0]).not.toBe(b.mock.calls[0][0]);
  });

  it("retains an unreadable client while its PID still exists and releases it on exit", async () => {
    const targets = ["PathOfExile_KG.exe", "PathOfExile_x64_KG.exe"];
    const previous = [{ pid: 15, name: targets[0], path: "C:\\POE1\\PathOfExile_KG.exe" }];
    scan.list.mockResolvedValueOnce(["15"]);
    expect(await getProcessesInfo(targets, previous)).toEqual(previous);
    scan.list.mockResolvedValueOnce([]);
    expect(await getProcessesInfo(targets, previous)).toEqual([]);
  });
  it("preserves the patch launcher on a failed full scan, then detects a new client", async () => {
    const targets = ["POE2_Launcher.exe", "PathOfExile_KG.exe"];
    const previous = [{ pid: 14, name: targets[0], path: "C:\\POE2\\POE2_Launcher.exe" }];
    scan.list.mockRejectedValueOnce(new Error("proc unavailable"));
    expect(await getProcessesInfo(targets, undefined, previous)).toEqual(previous);
    scan.list.mockResolvedValueOnce(["11"]);
    expect(await getProcessesInfo(targets, undefined, previous)).toMatchObject([{ pid: 11 }]);
  });
  it("does not signal game exit when a PID handoff coincides with a failed proc scan", async () => {
    const targets = ["PathOfExile_KG.exe", "PathOfExile_x64_KG.exe"];
    const previous = [{ pid: 14, name: targets[0], path: "C:\\POE1\\PathOfExile_KG.exe" }];
    scan.list.mockRejectedValueOnce(new Error("proc unavailable"));
    expect(await getProcessesInfo(targets, previous)).toEqual(previous);
    scan.list.mockResolvedValueOnce([]);
    expect(await getProcessesInfo(targets, previous)).toEqual([]);
  });
  it("ignores Steam helper arguments while recognizing game and Wine loader processes", async () => {
    const processes = await getProcessesInfo(["PathOfExile_KG.exe"]);
    expect(processes.map(({ pid }) => pid)).toEqual([11, 12, 13]);
    expect(processes[2].path).toBe("C:\\Path of Exile 2\\PathOfExile_KG.exe");
  });
});
