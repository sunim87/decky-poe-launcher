import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureComputerHardwareId } from "../game/computer-hardware-id";

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  isWineEnvironment: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  default: { execFile: mocks.execFile },
  execFile: mocks.execFile,
}));
vi.mock("electron", () => ({ app: { isPackaged: false } }));
vi.mock("../utils/wine", () => ({ isWineEnvironment: mocks.isWineEnvironment }));
vi.mock("../utils/logger", () => ({ logger: { warn: mocks.warn } }));
vi.mock("../utils/powershell", () => ({ PowerShellManager: {} }));
vi.mock("../events/EventBus", () => ({ eventBus: { emit: vi.fn() } }));
vi.mock("../context-provider", () => ({ ContextProvider: {} }));
vi.mock("../utils/config-utils", () => ({ setConfigWithEvent: vi.fn() }));

const key = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\SystemInformation";
const header = key.replace("HKLM", "HKEY_LOCAL_MACHINE");
const name = "ComputerHardwareId";
const query = ["query", key, "/v", name];
const missing = "reg: Unable to find the specified registry value";
const empty = name + " REG_SZ";
const secret = "private-identifier-never-log";

type Reply = (err: Error | null, stdout: Buffer, stderr: Buffer) => void;
const reply = (stdout: string, stderr = "", code: string | number = stderr ? 1 : 0) => {
  mocks.execFile.mockImplementationOnce((_cmd, _args, _options, cb: Reply) =>
    cb(code ? Object.assign(new Error(secret), { code }) : null, Buffer.from(stdout), Buffer.from(stderr)),
  );
};

const commands = () => mocks.execFile.mock.calls.map((call) => call[1]);

describe("official starter prefix identity", () => {
  beforeEach(() => {
    vi.stubEnv("WINEPREFIX", undefined);
    vi.stubEnv("STEAM_COMPAT_DATA_PATH", "/fixture/compatdata");
    mocks.execFile.mockReset().mockImplementation(() => { throw new Error("Unexpected command"); });
    mocks.isWineEnvironment.mockReturnValue(true);
    mocks.warn.mockClear();
  });

  afterEach(() => { vi.unstubAllEnvs(); });

  it("requires a Wine or Proton prefix even when SteamDeck=1", async () => {
    vi.stubEnv("SteamDeck", "1");
    vi.stubEnv("STEAM_COMPAT_DATA_PATH", undefined);
    await ensureComputerHardwareId();
    expect(commands()).toEqual([]);
    vi.stubEnv("WINEPREFIX", "/fixture/wine");
    reply(empty + " " + secret);
    await ensureComputerHardwareId();
    expect(commands()).toEqual([query]);
  });

  it("skips native systems and cancelled requests", async () => {
    mocks.isWineEnvironment.mockReturnValueOnce(false);
    await ensureComputerHardwareId();
    await ensureComputerHardwareId(() => false);
    expect(commands()).toEqual([]);
  });

  it.each([secret, "{---}", "0"])("preserves even an unusual existing value (%s)", async (existing) => {
    reply(header + "\r\n  " + empty + "   " + existing);
    await expect(ensureComputerHardwareId()).resolves.toBeUndefined();
    expect(commands()).toEqual([query]);
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["", "ERROR: Access is denied."],
    ["", secret],
    ["", missing + "\n" + secret],
    ["", ""],
    [header, ""],
    [empty + "\n" + empty + " " + secret, ""],
    [name + " REG_DWORD 0", ""],
    ["unexpected REG_SZ " + secret, ""],
  ])("fails closed on ambiguous reads (%s %s)", async (stdout, stderr) => {
    reply(stdout, stderr);
    await ensureComputerHardwareId();
    expect(commands()).toEqual([query]);
    expect(mocks.warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain(secret);
  });

  it("preserves values created during the missing-value check", async () => {
    reply("", missing);
    reply(header + "\r\n" + empty + " " + secret);
    await ensureComputerHardwareId();
    expect(commands()).toEqual([query, ["query", key]]);
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it("checks cancellation again after reading the registry", async () => {
    reply(empty);
    await ensureComputerHardwareId(vi.fn().mockReturnValueOnce(true).mockReturnValue(false));
    expect(commands()).toEqual([query]);
  });

  it("discards a cancelled request queued behind another prefix read", async () => {
    let current = true;
    reply(empty + " " + secret);
    const first = ensureComputerHardwareId();
    const second = ensureComputerHardwareId(() => current);
    current = false;
    await Promise.all([first, second]);
    expect(commands()).toEqual([query]);
  });

  it.each([
    ["empty", ""],
    ["missing value", header],
    ["missing key", "reg: Unable to find the specified registry key"],
  ])("sets a prefix-local UUID for %s and returns no identifier", async (state, listing) => {
    if (state === "empty") reply(empty);
    else {
      reply("", missing);
      if (state === "missing key") reply("", listing);
      else reply(listing);
    }
    reply("");
    await expect(ensureComputerHardwareId()).resolves.toBeUndefined();
    const add = ["add", key, "/v", name, "/t", "REG_SZ", "/d",
      expect.stringMatching(/^\{[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\}$/),
      "/f"];
    expect(commands()).toEqual(state === "empty" ? [query, add] : [query, ["query", key], add]);
    for (const [exe, , options] of mocks.execFile.mock.calls) {
      expect(exe).toBe("reg.exe");
      expect(options).toMatchObject({ windowsHide: true, timeout: 1000 });
    }
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it("serializes manual and game requests and retains the first value", async () => {
    reply(empty);
    reply("");
    reply(empty + " " + secret);
    await Promise.all([ensureComputerHardwareId(), ensureComputerHardwareId()]);
    expect(commands().map((args) => args[0])).toEqual(["query", "add", "query"]);
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it("does not expose the ID, diagnostics or command on failure", async () => {
    reply(empty);
    reply("", secret, "ETIMEDOUT");
    await expect(ensureComputerHardwareId()).resolves.toBeUndefined();
    mocks.execFile.mockImplementationOnce(() => { throw new Error(secret); });
    await expect(ensureComputerHardwareId()).resolves.toBeUndefined();
    expect(mocks.warn).toHaveBeenCalledTimes(2);
    const logged = JSON.stringify(mocks.warn.mock.calls);
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain(commands()[1][7]);
  });
});
