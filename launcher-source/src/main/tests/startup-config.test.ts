// @vitest-environment node
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";

import { compareVersions } from "../../shared/version";
import { repairStartupConfig } from "../config/startup-config";
import { gameFromPath } from "../utils/game-process-context";

let folder: string;
let file: string;
beforeEach(() => {
  folder = mkdtempSync(path.join(os.tmpdir(), "poe-config-"));
  file = path.join(folder, "config.json");
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

it("leaves first launch and existing valid settings untouched", () => {
  expect(repairStartupConfig(file)).toBeUndefined();
  expect(readdirSync(folder)).toEqual([]);
  const original = '{ "activeGame":"POE2", "lsfgEnabled":true, "future":1 }';
  writeFileSync(file, original);
  expect(repairStartupConfig(file)).toBeUndefined();
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(readdirSync(folder)).toEqual(["config.json"]);
});

it.each(["", '{"activeGame":', "null", "[]"])(
  "preserves invalid config bytes and recovers only once (%s)",
  (original) => {
    writeFileSync(file, original);
    const backup = repairStartupConfig(file);
    expect(backup).toBeTruthy();
    expect(readFileSync(path.join(folder, backup!), "utf8")).toBe(original);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({});
    expect(repairStartupConfig(file)).toBeUndefined();
    expect(readdirSync(folder)).toHaveLength(2);
  },
);

it("keeps valid paths, game, unknown keys and schedules when repairing individual values", () => {
  const good = {
    id: "test",
    gameId: "POE1",
    serviceId: "Kakao Games",
    targetTime: "2031-01-01T00:00:00Z",
  };
  const paths = { "Kakao Games": { POE2: "D:\\Path of Exile 2" } };
  const original = JSON.stringify({
    patchReservations: [
      null,
      good,
      { ...good, id: "invalid", targetTime: "?" },
    ],
    activeGame: "POE2",
    serviceChannel: "GGG",
    frameGenerationMode: "broken",
    gameInstallPaths: paths,
    fsrLiteEnabled: "false",
    themeCache: null,
    lsfgMultiplier: "-1",
    extra: { retained: true },
  });
  writeFileSync(file, original);
  const backup = repairStartupConfig(file);
  expect(readFileSync(path.join(folder, backup!), "utf8")).toBe(original);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    patchReservations: [good],
    activeGame: "POE2",
    serviceChannel: "GGG",
    gameInstallPaths: paths,
    frameGenerationMode: "",
    fsrLiteEnabled: false,
    lsfgMultiplier: "2",
    themeCache: {},
    extra: { retained: true },
  });
});
it("repairs malformed game path slots before process matching without erasing a valid sibling", () => {
  const original = JSON.stringify({
    gameInstallPaths: {
      "Kakao Games": {
        POE1: { path: "invalid" },
        POE2: "D:\\Custom",
        retained: 25,
      },
      GGG: ["corrupt"],
      other: { legacy: true },
    },
  });
  writeFileSync(file, original);
  const backup = repairStartupConfig(file);
  const paths = JSON.parse(readFileSync(file, "utf8")).gameInstallPaths;
  expect(
    gameFromPath("D:\\Custom\\PathOfExile_KG.exe", paths["Kakao Games"]),
  ).toBe("POE2");
  expect(paths["Kakao Games"]).toEqual({
    POE1: "",
    POE2: "D:\\Custom",
    retained: 25,
  });
  expect(paths.GGG).toEqual({ POE1: "", POE2: "" });
  expect(paths.other).toEqual({ legacy: true });
  expect(readFileSync(path.join(folder, backup!), "utf8")).toBe(original);
  expect(repairStartupConfig(file)).toBeUndefined();
});

it("repairs duplicate schedule IDs and strips transient retry flags on startup", () => {
  const valid = {
    id: "schedule", gameId: "POE1", serviceId: "Kakao Games",
    targetTime: "2030-01-01T12:00:00.000Z",
  };
  const second = { ...valid, gameId: "POE2" };
  writeFileSync(file, JSON.stringify({
    patchReservations: [
      { ...valid, retryCount: -9 }, valid, second,
      { ...valid, id: "   " }, { ...valid, id: "broken", targetTime: "0" },
    ],
  }));
  expect(repairStartupConfig(file)).toBeTruthy();
  const restored = JSON.parse(readFileSync(file, "utf8")).patchReservations;
  expect(restored).toHaveLength(2);
  expect(restored[0]).toEqual(valid);
  expect(restored[1]).toEqual({ ...second, id: expect.any(String) });
  expect(restored[1].id).not.toBe(valid.id);
  expect(repairStartupConfig(file)).toBeUndefined();
});

it("does not discard a readable UTF-8 file with a byte order mark", () => {
  writeFileSync(file, '\uFEFF{"activeGame":"POE2"}');
  repairStartupConfig(file);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    activeGame: "POE2",
  });
});
it("propagates read errors without attempting to reset configuration", () => {
  expect(() => repairStartupConfig(folder)).toThrow();
  expect(readdirSync(folder)).toEqual([]);
});

it("repairs invalid version records before startup comparison without losing another game's records", () => {
  const valid = {
    version: "1.2.3",
    webRoot: "https://example.test/patch/1.2.3/",
    timestamp: 11,
  };
  const original = {
    closeAction: "broken",
    newsOpenMode: "bad-mode",
    knownGameVersions: {
      "POE1_Kakao Games": valid,
      POE2_GGG: { ...valid, version: 42 },
      "POE2_Kakao Games": { ...valid, webRoot: ["broken"] },
    },
  };
  writeFileSync(file, JSON.stringify(original));
  repairStartupConfig(file);
  const result = JSON.parse(readFileSync(file, "utf8"));
  expect(() =>
    compareVersions("2.0", result.knownGameVersions.POE2_GGG?.version),
  ).not.toThrow();
  expect(result.knownGameVersions).toEqual({ "POE1_Kakao Games": valid });
  expect(result.closeAction).toBe("minimize");
  expect(result.newsOpenMode).toBe("inline");
  expect(repairStartupConfig(file)).toBeUndefined();
});
