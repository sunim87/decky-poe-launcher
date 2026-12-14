// @vitest-environment node
import { expect, it, vi } from "vitest";
import { patchReason } from "../game/fsr-patch";
vi.mock("../utils/logger", () => ({ logger: { log: vi.fn() } }));
const root =
  "[INFO Client 1] Web root: https://patch.poe2.kakaogames.com/production/patch/1.0.0.2.6/\n";
const check = "Finished checking files\n";
const ready = "[STARTUP] Device in 3s\n";
const queued =
  "2026/12/12 19:40:27 [INFO Client 1] Queue file to download: D3D12/D3D12Core.dll\n";
const version = "1.0.0.2.6";
it("isolates a new version or missing DLL", () => {
  expect(patchReason(root + ready, "1.0.0.2.7", 1)).toBe("new-version");
  expect(patchReason(root + ready, version, 0)).toBe("missing-core");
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
