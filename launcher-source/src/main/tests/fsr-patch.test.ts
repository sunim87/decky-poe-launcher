// @vitest-environment node
import fs from "node:fs/promises";

import { expect, it, vi } from "vitest";

import { needsPatchIsolation, patchReason } from "../game/fsr-patch";
import { LogParser } from "../utils/LogParser";

vi.mock("../utils/logger", () => ({ logger: { log: vi.fn() } }));
vi.mock("../utils/wine", () => ({ isWineEnvironment: () => true }));
vi.mock("../utils/version-sources/masterSocket", () => ({
  fetchMasterWebRoot: vi.fn().mockRejectedValue(new Error("offline")),
}));
const root =
  "[INFO Client 1] Web root: https://patch.poe2.kakaogames.com/production/patch/1.0.0.2.6/\n";
const check = "Finished checking files\n";
const ready = "[STARTUP] Device in 3s\n";
const queued =
  "2026/12/12 19:40:27 [INFO Client 1] Queue file to download: D3D12/D3D12Core.dll\n";
const version = "1.0.0.2.6";
it("reads the entire patch tail from one handle even on short reads", async () => {
  const data = Buffer.from("old\n" + root + queued);
  const close = vi.fn();
  const open = vi.spyOn(fs, "open").mockResolvedValue({
    stat: async () => ({ size: data.length }),
    read: async (out: Buffer, offset: number, size: number, pos: number) => ({
      bytesRead: data.copy(out, offset, pos, pos + Math.min(size, 12)),
    }),
    close,
  } as unknown as fs.FileHandle);
  try {
    expect(await LogParser.readLastPart("client", data.length - 4)).toBe(root + queued);
    expect(close).toHaveBeenCalledOnce();
    expect(await LogParser.readLastPart("client", data.length - 5)).toBe(queued);
    expect(await LogParser.readLastPart("client", 5)).toBe("");
  } finally {
    open.mockRestore();
  }
});
it.each(["[Chat] ", "#Player: ", "@From Someone: ", "<Team> 닉네임: ", "Player: ", "#Player: " + "x".repeat(1200)])(
  "ignores patch phrases quoted in client chat (case %#)",
  (sender) => {
    const chat = "2026/12/12 19:42:03 123 abc [INFO Client 1] " + sender;
    for (const message of [
      "Sharing violation\n",
      queued,
      "***** KAKAO LOG FILE OPENING *****\n",
      root.replace(version, "1.2.3"),
    ]) {
      expect(patchReason(root + ready + chat + message, version, 1)).toBeNull();
    }
    expect(patchReason(root + queued + check + chat + ready, version, 1)).toBe(
      "pending-core",
    );
    expect(patchReason(root + chat + check, version, 1)).toBe("interrupted-check");
  },
);
it("isolates a new version or missing DLL", () => {
  expect(patchReason(root + ready, "1.0.0.2.7", 1)).toBe("new-version");
  expect(patchReason(root + ready, version, 0)).toBe("missing-core");
});
it("checks actual client log records after chat with similarly worded failures", () => {
  const chat = "[INFO Client 1] #Player: Sharing violation\n";
  const failure = "[ERROR Client 1] Failed writing received data\n";
  const startup = "[INFO Client 1] [STARTUP] Device in 3s\n";
  expect(patchReason(root + chat + startup + chat + failure, version, 1)).toBe(
    "write-failed",
  );
  expect(patchReason(root + failure + startup + chat, version, 1)).toBeNull();
});
it("does not confuse file checking with successful download", () => {
  expect(patchReason(root + queued + check, version, 1)).toBe("pending-core");
  expect(
    patchReason(
      root + queued + check,
      version,
      new Date("2026-12-12T19:42:03").getTime(),
    ),
  ).toBeNull();
});
it("keeps protection on retry and restores on a fresh clean session", () => {
  const failure = root + check + "Sharing violation\n";
  expect(patchReason(failure, null, 1)).toBe("write-failed");
  expect(patchReason(failure + root + check + ready, version, 1)).toBeNull();
  expect(patchReason(root + ready, null, 1)).toBeNull();
});
it("isolates an interrupted or initial check", () => {
  expect(patchReason("", version, 1)).toBe("no-session");
  expect(patchReason(root, version, 1)).toBe("interrupted-check");
});
it("keeps protection on a lowercase file sharing error after checking files", () => {
  const failure = root + check + "[ERROR Client 1] D3D12Core.dll: sharing violation\n";
  expect(patchReason(failure, version, 1)).toBe("write-failed");
  expect(patchReason(failure + ready, version, 1)).toBeNull();
});
it("does not treat a differently suffixed filename as an unfinished D3D12 core write", () => {
  expect(patchReason(root + queued.replace(".dll", ".dll.bak") + check, version, 1)).toBeNull();
});
it("never borrows a previous session's startup if a new Kakao check died before Web root", () => {
  const start = "***** KAKAO LOG FILE OPENING *****\n";
  expect(patchReason(root + ready + start, version, 1)).toBe("no-session");
  expect(
    patchReason(root + ready + start + root + ready, version, 1),
  ).toBeNull();
});
it("uses the newest retry of the same core download", () => {
  const log = root + queued + queued.replace("19:40:27", "19:43:27") + check;
  const firstWrite = new Date("2026-12-12T19:42:03").getTime();
  expect(patchReason(log, version, firstWrite)).toBe("pending-core");
  expect(patchReason(log + ready, version, firstWrite)).toBeNull();
});
it("does not reuse a previous check when a second core download was interrupted", () => {
  const log =
    root + queued + check + ready + queued.replace("19:40:27", "19:43:27");
  const partialWrite = new Date("2026-12-12T19:43:28").getTime();
  expect(patchReason(log, version, partialWrite)).toBe("interrupted-check");
  expect(patchReason(log + check + ready, version, partialWrite)).toBeNull();
});
it("keeps isolation when the queued core entry lacks a parseable timestamp", () => {
  expect(patchReason(root + queued.slice(20) + check, version, 1)).toBe(
    "pending-core",
  );
});
it("avoids the 32 MiB reread if the latest session boundary is in the normal tail", async () => {
  const tail =
    "x".repeat(1024 * 1024) + "\n***** KAKAO LOG FILE OPENING *****\n";
  const read = vi.spyOn(LogParser, "readLastPart").mockResolvedValue(tail);
  try {
    expect(await needsPatchIsolation("missing-client")).toBe(true);
    expect(read).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      2 * 1024 * 1024,
    );
  } finally {
    read.mockRestore();
  }
});
