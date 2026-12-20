import { describe, expect, it, vi } from "vitest";

import { getProcessesInfo } from "../utils/process";

const execute = vi.hoisted(() => vi.fn());
vi.mock("../utils/wine", () => ({ isWineEnvironment: () => false }));
vi.mock("../utils/powershell", () => ({
  PowerShellManager: { getInstance: () => ({ execute }) },
}));

describe("Windows game process queries", () => {
  const name = "PathOfExile_KG.exe";
  const previous = [{ name, path: "C:/POE1/" + name, pid: 43 }];
  const scan = () => getProcessesInfo([name], undefined, previous);

  it.each([
    { code: 1, stdout: "", stderr: "connection lost" },
    { code: 0, stdout: "{", stderr: "" },
    { code: 0, stdout: '[{"Id":43}]', stderr: "" },
  ])("keeps the tracked client after an invalid result %j", async (result) => {
    execute.mockResolvedValueOnce(result);
    expect(await scan()).toEqual(previous);
    execute.mockResolvedValueOnce({ code: 0, stdout: "", stderr: "" });
    expect(await scan()).toEqual([]);
  });

  it("keeps a client on rejection, then accepts a handoff without a readable path", async () => {
    execute.mockRejectedValueOnce(new Error("query failed"));
    expect(await scan()).toEqual(previous);
    execute.mockResolvedValueOnce({
      code: 0, stdout: '{"Id":44,"Name":"PathOfExile_KG","Path":null}', stderr: "",
    });
    expect(await scan()).toEqual([{ name, path: "", pid: 44 }]);
  });
});
