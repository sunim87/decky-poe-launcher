// @vitest-environment node
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { it, expect, vi } from "vitest";

import {
  cacheCheck,
  failed,
  scope,
  lastFailures,
  logFindings,
  storageSummary,
} from "../game/failure-report";
import { watchPoe1, onPoe1Start } from "../game/poe1-navigation";
import {
  beginReportRun,
  observeClient,
  clientSummary,
  mountedFormat,
} from "../game/report-session";

it("separates games, stages and strips personal data", () => {
  failed(
    "설치 파일 저장",
    Object.assign(new Error("[TEMP] /home/private?token=secret"), {
      code: "ENOSPC",
    }),
    scope("POE1", "Kakao Games"),
  );
  const report = lastFailures("POE1", "Kakao", null);
  expect(report).toContain("설치 파일 저장 실패 · 임시 폴더");
  expect(report).toContain("ENOSPC");
  expect(report).not.toMatch(/private|secret/);
  expect(lastFailures("POE2", "Kakao", null)).toBe("");
});
it("distinguishes generic destination failures from known causes", () => {
  expect(
    logFindings(
      "Failed writing received data to disk/application https://example/D3D12/D3D12Core.dll?token=abc",
    ),
  ).toBe("D3D12Core.dll · 패치 쓰기 실패 (원인 미확인)");
  expect(logFindings("[INFO Client 1] #someone: ENOSPC")).toBe("");
  expect(logFindings("error 32")).toContain("공유 위반");
  expect(logFindings("error 320")).toBe("");
  expect(logFindings("DXGI_ERROR_DEVICE_REMOVED")).toContain("그래픽 장치");
  expect(logFindings("EACCES")).toContain("접근 거부");
});
it("preserves game files and leaves no probe", async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "poetest-"));
  try {
    await fs.writeFile(path.join(dir, "Content.ggpk"), "test");
    expect(await storageSummary(dir, "POE2", "Kakao")).toContain(
      "Content.ggpk 열기 가능",
    );
    expect(await fs.readdir(dir)).toEqual(["Content.ggpk"]);
    expect(await fs.readFile(path.join(dir, "Content.ggpk"), "utf8")).toBe(
      "test",
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
it("recognizes a nested read-only mount", () => {
  expect(
    mountedFormat(
      "Z:/mnt/game",
      "",
      "1 2 3 / / rw - ext4 x rw\n2 3 4 / /mnt ro - ntfs3 x ro",
      true,
    ),
  ).toBe("ro");
});
it("separates short exits from graceful shutdown", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(10000);
  try {
    await beginReportRun("xyz", "POE1", "Kakao");
    observeClient("POE1", "Kakao", 123, true);
    clock.mockReturnValue(14000);
    observeClient("POE1", "Kakao", 123, false);
    clock.mockReturnValue(19000);
    expect(clientSummary("xyz", "POE1", "Kakao", "")).toContain(
      "30초 이내 종료",
    );
    expect(
      clientSummary(
        "xyz",
        "POE1",
        "Kakao",
        "[INFO Client 123] Closing game gracefully",
      ),
    ).not.toContain("30초 이내 종료");
  } finally {
    clock.mockRestore();
  }
});

it("keeps Wine crash evidence while filtering ignored preloads", () => {
  expect(
    logFindings(
      "ERROR: LD_PRELOAD no such file: ignored.\nwine: Unhandled page fault on read access",
    ),
  ).toBe("예외·충돌 기록");
});
it("does not infer patch permissions from unrelated client errors", () => {
  expect(logFindings("Access is denied")).toBe("대상 미확인 · 접근 거부");
  expect(logFindings("Content.ggpk EACCES")).toContain("게임 파일 권한");
  expect(logFindings("[INFO Client 42] #abc: patch Access denied")).toBe("");
});

it("confirms only a new POE1 handoff and expires abandoned navigation", async () => {
  vi.useFakeTimers();
  try {
    onPoe1Start();
    const first = watchPoe1();
    const stale = first.handedOff();
    const next = watchPoe1();
    expect(await stale).toBe(false);
    expect(first.current()).toBe(false);
    const wait = next.handedOff();
    const duplicate = next.handedOff();
    expect(duplicate).toBe(wait);
    onPoe1Start();
    expect(await wait).toBe(true);
    expect(await duplicate).toBe(true);
    expect(await next.handedOff()).toBe(true);
    const failure = watchPoe1().handedOff();
    await vi.advanceTimersByTimeAsync(10000);
    expect(await failure).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
it("checks only the affected cache without exposing paths or changing data", async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), "lmdb-"));
  try {
    const dir = path.join(root, "Path of Exile", "Shaders");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "data.mdb"), "sample");
    const log =
      "Failed to open LMDB environment at C:/private/Shaders. Error: Access denied";
    const result = await cacheCheck("POE1", log, root);
    expect(await cacheCheck("POE1", "[INFO Client 7] #Bluejay: " + log, root)).toBe("");
    expect(await cacheCheck("POE1", "[INFO Client 7] Abnormal disconnect: " + log, root)).toBe("");
    expect(result).toContain("data.mdb 열기 가능");
    expect(result).not.toContain(root);
    expect(result).not.toContain("Pipelines");
    expect(await cacheCheck("POE2", log, root)).not.toContain("data.mdb");
    expect(await fs.readdir(dir)).toEqual(["data.mdb"]);
    expect(await fs.readFile(path.join(dir, "data.mdb"), "utf8")).toEqual(
      "sample",
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
