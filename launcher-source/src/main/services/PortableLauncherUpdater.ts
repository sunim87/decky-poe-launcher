import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";

import axios from "axios";
import { app } from "electron";

import { assertPoeStopped } from "../game/fsr-lite";

import type { UpdateStatus } from "../../shared/types";

const FEED =
  "https://github.com/sunim87/decky-poe-launcher/releases/latest/download/launcher-update.json";
const PREFIX =
  "https://github.com/sunim87/decky-poe-launcher/releases/download/";
interface Manifest {
  schema: number;
  build: number;
  version: string;
  url: string;
  size: number;
  sha256: string;
}
type Status = (value: UpdateStatus) => void;
let pendingUpdate: Promise<void> | null = null;
let pendingRestart: Promise<void> | null = null;

export function portableUpdateBusy() {
  return !!(pendingUpdate || pendingRestart);
}

export function validateLauncherUpdate(value: unknown): Manifest {
  if (!value || typeof value !== "object")
    throw new Error("런처 업데이트 정보가 올바르지 않습니다.");
  const data = value as Manifest;
  if (
    data.schema !== 1 ||
    !Number.isSafeInteger(data.build) ||
    data.build < 1 ||
    typeof data.version !== "string" ||
    !data.version.trim() ||
    data.version.length > 80 ||
    typeof data.url !== "string" ||
    !data.url.startsWith(PREFIX) ||
    // Dot segments or encoding could lead out of this repository.
    !/^\w[\w.+-]*\/\w[\w.+-]*\.zip$/.test(data.url.slice(PREFIX.length)) ||
    !Number.isSafeInteger(data.size) ||
    data.size <= 0 ||
    data.size > 1536 * 1024 * 1024 ||
    typeof data.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(data.sha256)
  ) {
    throw new Error("런처 업데이트 정보 검증에 실패했습니다.");
  }
  return data;
}

function location() {
  const linux = process.env.POE_LAUNCHER_BASE;
  if (!linux?.startsWith("/") || linux.includes("\n"))
    throw new Error(
      "Decky 플러그인의 런처 설치/복구로 업데이트 지원을 먼저 설치해 주세요.",
    );
  return { linux, wine: `Z:${linux.replace(/\//g, "\\")}` };
}

export function migratePortableLauncherWrapper() {
  const linux = process.env.POE_LAUNCHER_BASE;
  if (!linux?.startsWith("/") || linux.includes("\n")) return;
  const child = spawn(
    "C:\\windows\\system32\\start.exe",
    [
      "/wait",
      "/unix",
      "/usr/bin/python3",
      `${linux}/launcher/resources/launcher_updater.py`,
      "--base",
      linux,
      "--migrate-wrapper",
    ],
    { stdio: "ignore", windowsHide: true },
  );
  child.on("error", () => {});
}

async function readCurrentBuild(wine: string): Promise<number> {
  try {
    const marker = JSON.parse(
      await fs.readFile(`${wine}\\launcher\\.launcher-build.json`, "utf8"),
    );
    if (Number.isSafeInteger(marker?.build) && marker.build >= 0)
      return marker.build;
  } catch {
    // An unreadable marker cannot establish whether this would be a downgrade.
  }
  throw new Error(
    "현재 런처 빌드를 확인할 수 없습니다. Decky에서 런처를 복구해 주세요.",
  );
}

function runOnce(operation: () => Promise<void>): Promise<void> {
  // A background check must not replace the archive being applied.
  if (pendingRestart) return Promise.resolve();
  pendingUpdate ??= Promise.resolve()
    .then(operation)
    .finally(() => {
      pendingUpdate = null;
    });
  return pendingUpdate;
}

export function checkPortableLauncherUpdate(notify: Status, isBusy?: () => boolean) {
  return runOnce(() => checkImpl(notify, isBusy));
}

async function checkImpl(notify: Status, isBusy?: () => boolean) {
  notify({ state: "checking" });
  const { wine } = location();
  const current = await readCurrentBuild(wine);
  const response = await axios.get(FEED, {
    timeout: 15000,
    maxContentLength: 65536,
  });
  const manifest = validateLauncherUpdate(response.data);
  // A game can start while GitHub is responding. Defer the large download.
  if (manifest.build <= current || isBusy?.()) {
    notify({ state: "idle" });
    return;
  }
  notify({ state: "available", version: manifest.version, changelogs: [] });
  await downloadImpl(notify);
}

export function downloadPortableLauncherUpdate(notify: Status): Promise<void> {
  return runOnce(() => downloadImpl(notify));
}

async function downloadImpl(notify: Status) {
  const { linux, wine } = location();
  const requestId = randomUUID();
  const statusFile = `${wine}\\launcher-update-status.json`;
  let spawnError: Error | undefined;
  let exitCode: number | null | undefined;
  const child = spawn(
    "C:\\windows\\system32\\start.exe",
    [
      "/wait",
      "/unix",
      "/usr/bin/python3",
      `${linux}/launcher_updater.py`,
      "--base",
      linux,
      "--download-only",
      "--request-id",
      requestId,
    ],
    { stdio: "ignore", windowsHide: true },
  );
  child.once("error", (error) => {
    spawnError = error;
  });
  child.once("exit", (code) => {
    exitCode = code;
  });
  notify({ state: "downloading", progress: 0 });
  // SteamOS may correct its wall clock after reconnecting to Wi-Fi.
  const started = performance.now();
  const startupDeadline = started + 20000;
  let downloading = false;
  let lastProgress = 0;
  let lastVersion: string | undefined;
  let nextGrowthCheck = started + 60000;
  let previousBytes: number | undefined;
  const deadline = started + 15 * 60 * 1000;
  while (performance.now() < deadline) {
    if (spawnError) throw spawnError;
    let state:
      | {
          requestId?: string;
          state?: string;
          progress?: number;
          version?: string;
          message?: string;
        }
      | undefined;
    try {
      state = JSON.parse(await fs.readFile(statusFile, "utf8"));
    } catch {
      /* Helper is starting or atomically replacing the status. */
    }
    if (state?.requestId === requestId) {
      if (state.state === "downloading") downloading = true;
      if (state.state === "error")
        throw new Error(
          state.message || "런처 업데이트 다운로드에 실패했습니다.",
        );
      if (state.state === "downloaded" && state.version) {
        notify({ state: "downloaded", version: state.version });
        return;
      }
      if (state.state === "idle") {
        notify({ state: "idle" });
        return;
      }
      if (state.state === "downloading") {
        const progress = typeof state.progress === "number" && Number.isFinite(state.progress)
          ? Math.max(lastProgress, Math.min(100, state.progress))
          : lastProgress;
        if (progress > lastProgress) {
          nextGrowthCheck = performance.now() + 60000;
          previousBytes = undefined;
        }
        if (lastProgress !== progress || lastVersion !== state.version) {
          notify({ state: "downloading", progress, version: state.version });
          lastProgress = progress;
          lastVersion = state.version;
        }
      }
    }
    // The helper publishes in 5% steps. Identical percentages alone cannot
    // distinguish a slow connection from a helper that has stopped writing.
    if (downloading && performance.now() >= nextGrowthCheck) {
      const size = await fs.stat(`${wine}\\.launcher-update.download`)
        .then((file) => file.size, () => undefined);
      if (size !== undefined && previousBytes !== undefined && size <= previousBytes)
        throw new Error("업데이트 다운로드가 진행되지 않습니다. 연결 상태와 저장 공간을 확인한 뒤 다시 시도해 주세요.");
      if (size === undefined && previousBytes === -1)
        throw new Error("다운로드 도우미의 진행 상태를 확인하지 못했습니다. 다시 시도해 주세요.");
      previousBytes = size ?? -1;
      nextGrowthCheck = performance.now() + 60000;
    }
    // Wine start.exe can exit (including code 4) while Python is still
    // downloading. A matching progress record takes precedence over its exit.
    if (exitCode === 75 && !downloading)
      throw new Error(
        "다른 업데이트 작업이 진행 중입니다. 잠시 후 다시 시도해 주세요.",
      );
    if (!downloading && performance.now() >= startupDeadline)
      throw new Error(
        "업데이트 도우미가 응답하지 않습니다. 다시 시도하거나 Decky에서 런처를 복구해 주세요.",
      );
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(
    "업데이트 다운로드 시간이 초과됐습니다. 다음 실행 때 다시 시도합니다.",
  );
}

export function restartForPortableLauncherUpdate(isBusy?: () => boolean) {
  pendingRestart ??= restartImpl(isBusy).finally(() => {
    pendingRestart = null;
  });
  return pendingRestart;
}

async function restartImpl(isBusy?: () => boolean) {
  if (pendingUpdate || isBusy?.())
    throw new Error("진행 중인 작업이 끝난 후 업데이트를 적용해 주세요.");
  const { wine } = location();
  const manifest = validateLauncherUpdate(
    JSON.parse(
      await fs.readFile(`${wine}\\launcher-update-pending.json`, "utf8"),
    ),
  );
  const current = await readCurrentBuild(wine);
  const archive = await fs
    .stat(`${wine}\\.launcher-update.zip`)
    .catch(() => null);
  if (
    manifest.build <= current ||
    !archive?.isFile() ||
    archive.size !== manifest.size
  )
    throw new Error(
      "적용할 업데이트 파일을 확인할 수 없습니다. 업데이트를 다시 확인해 주세요.",
    );
  await assertPoeStopped();
  if (pendingUpdate || isBusy?.())
    throw new Error("진행 중인 작업이 끝난 후 업데이트를 적용해 주세요.");
  const flag = `${wine}\\launcher-update-restart.flag`;
  try {
    await fs.writeFile(flag, "restart", "utf8");
    if (isBusy?.())
      throw new Error("진행 중인 작업이 끝난 후 업데이트를 적용해 주세요.");
    app.quit();
  } catch (error) {
    // The shell checks existence alone. Even an empty file left by a failed
    // write would cause a later, ordinary exit to restart the launcher.
    await fs.rm(flag, { force: true });
    throw error;
  }
}
