// @vitest-environment node
import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import net from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AdminCommand, PowerShellManager } from "../utils/powershell";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));
vi.mock("../utils/wine", () => ({ isWineEnvironment: () => false }));
vi.mock("../utils/logger", () => ({ Logger: class {
  log() {} warn() {} error() {} silent() { return this; }
} }));

// No PowerShell process starts here. A local client plays the worker.
function worker() {
  const args: string[] = spawn.mock.calls.at(-1)![1];
  const joined = args.join(" ");
  const encoded = joined.match(/EncodedCommand"?,? "?([A-Za-z0-9+/=]+)/)![1];
  const script = Buffer.from(encoded, "base64").toString("utf16le");
  const pipe = script.match(/\$pipeName = "([^"]+)"/)![1];
  const secret = script.match(/GetBytes\("([0-9a-f]{64})"\)/)![1];
  const sign = (text: string) => createHmac("sha256", secret).update(text).digest("hex").toUpperCase();
  return { pipe: "\\\\.\\pipe\\" + pipe, sign };
}
const connect = (pipe: string) => new Promise<net.Socket>((resolve, reject) => {
  const socket = net.connect(pipe, () => resolve(socket));
  socket.once("error", reject);
});
const closed = (socket: net.Socket) => new Promise<void>((resolve) => {
  socket.on("error", () => undefined);
  socket.once("close", () => resolve());
  socket.resume();
});

describe("AdminCommand", () => {
  it("limits elevated work to checked operations", async () => {
    expect(AdminCommand.terminate(17).script).toBe("taskkill /PID 17 /F");
    expect(AdminCommand.terminate(17, true).script).toBe("taskkill /PID 17 /F /T");
    for (const pid of [0, 4, -1, 1.5, NaN, "17" as never])
      expect(() => AdminCommand.terminate(pid)).toThrow();
    expect(() => AdminCommand.removeScheduledTask('a" -b')).toThrow();
    await expect(PowerShellManager.getInstance().executeAdmin("Write-Output 1" as never)).rejects.toThrow("허용되지 않은");
    await expect(PowerShellManager.getInstance().executeAdmin({ script: "Write-Output 1" } as never)).rejects.toThrow("허용되지 않은");
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe.runIf(process.platform === "win32")("PowerShell session", () => {
  let manager: PowerShellManager;
  beforeEach(() => {
    spawn.mockReset().mockImplementation(() => Object.assign(new EventEmitter(), { kill: vi.fn() }));
    manager = Reflect.construct(PowerShellManager, []);
  });
  afterEach(() => manager.cleanup());

  it.each(["normal", "admin"])("sends %s commands only to the worker it started", async (kind) => {
    const pending = kind === "admin"
      ? manager.executeAdmin(AdminCommand.connect())
      : manager.execute("Get-Date");
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    const { pipe, sign } = worker();

    const stranger = await connect(pipe);
    const received = vi.fn();
    stranger.on("data", received);
    const gone = closed(stranger);
    stranger.write("not the worker\n");
    await gone;
    expect(received).not.toHaveBeenCalled();

    const real = await connect(pipe);
    const line = new Promise<string>((resolve) => real.once("data", (data) => resolve(String(data))));
    real.write(sign("launcher-worker") + "\n");
    const request = JSON.parse(await line);
    expect(request.mac).toBe(sign(request.id + "\n" + request.command));

    // The established session cannot be replaced.
    const late = await connect(pipe);
    const lateGone = closed(late);
    late.write(sign("launcher-worker") + "\n");
    await lateGone;

    real.write(JSON.stringify({ id: request.id, stdout: "한글", stderr: "", code: 0 }) + "\n");
    await expect(pending).resolves.toEqual({ stdout: "한글", stderr: "", code: 0 });
    real.destroy();
  });
});
