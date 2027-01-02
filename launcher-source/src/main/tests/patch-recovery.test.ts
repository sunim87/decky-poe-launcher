// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { beforeEach, afterEach, it, expect, vi } from "vitest";

import { windowsBinaryFixture } from "./windows-binary-fixture";
import { eventBus } from "../events/EventBus";
import { PatchManager, previewPatchBackup } from "../services/PatchManager";
import { LogParser } from "../utils/LogParser";

const request = vi.hoisted(() => vi.fn());
const resolveRemote = vi.hoisted(() => vi.fn());
vi.mock("axios", () => ({ default: request }));
vi.mock("../events/EventBus", () => ({ eventBus: { emit: vi.fn() } }));
vi.mock("../utils/logger", () => ({
  Logger: class {
    log() {}
    error() {}
  },
}));
vi.mock("../utils/RemoteVersionResolver", () => ({
  RemoteVersionResolver: { resolve: resolveRemote },
}));
let dir: string;
let manager: PatchManager;
const binary = windowsBinaryFixture();
const target = { gameId: "POE2", serviceId: "Kakao Games" } as const;
const data = (length = binary.length) => ({
  headers: { "content-length": String(length) },
  data: Readable.from([binary]),
});
const run = (files = ["game.exe"], fallback?: string) =>
  manager["processDownloads"](dir, "https://primary.kakaogames.com/", files, target, fallback);
beforeEach(async () => {
  request.mockReset();
  resolveRemote.mockReset();
  manager = new PatchManager({ getConfig: () => true } as never);
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "poe-recovery-"));
  await fs.writeFile(path.join(dir, "game.exe"), "old");
  await fs.mkdir(path.join(dir, ".patch_backups"));
  await fs.writeFile(path.join(dir, ".patch_backups/old.exe"), "backup");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});
const failingRename = (shouldFail: (from: string, to: string) => boolean) => {
  const rename = fs.rename;
  vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (shouldFail(String(from), String(to))) {
      throw Object.assign(new Error("sharing violation"), { code: "EBUSY" });
    }
    return rename(from, to);
  });
};
it.each(["POE1", "POE2"] as const)(
  "recovers %s executables before the first game log exists",
  async (game) => {
    resolveRemote.mockResolvedValue({
      webRoot: "https://primary.kakaogames.com/",
      source: "test",
      version: "1",
    });
    request.mockImplementation(async () => data());
    expect(await manager.startSelfDiagnosis(dir, "Kakao Games", game)).toBe(
      true,
    );
    expect(resolveRemote).toHaveBeenCalledWith(game);
    expect(await fs.readFile(path.join(dir, "PathOfExile_KG.exe"))).toEqual(
      binary,
    );
    expect(manager["fileStates"].size).toBe(0);
    expect(manager.active).toBe(false);
  },
);
it("distinguishes backup URLs and exact process IDs in a shared patch log", async () => {
  const file = path.join(dir, "KakaoClient.txt");
  await fs.writeFile(
    file,
    [
      "[INFO Client 12] Web root: https://primary.kakaogames.com/",
      "[INFO Client 12] Backup Web root: https://backup.kakaogames.com/",
      "[DEBUG Client 123] Web root: https://other.kakaogames.com/",
    ].join("\n"),
  );
  expect(
    await manager["analyzeLog"]("Kakao Games", file, "OPENING"),
  ).toMatchObject({
    webRoot: "https://primary.kakaogames.com/",
    backupWebRoot: "https://backup.kakaogames.com/",
  });
  expect(
    LogParser.extractWebRoot("Backup Web root: https://backup.kakaogames.com/"),
  ).toBeNull();
});
it.each(["webRoot", "backupWebRoot"] as const)(
  "uses a live %s and skips another revision's file queue",
  async (key) => {
    const root = "https://live.kakaogames.com/patch/1.2.4/";
    await fs.mkdir(path.join(dir, "logs"));
    await fs.writeFile(
      path.join(dir, "logs/Client.txt"),
      [
        "[INFO Client 12] Web root: https://stale.kakaogames.com/patch/1.2.3/",
        "[INFO Client 12] Queue file to download: old.bundle",
        "[ERROR Client 12] Transferred a partial file",
      ].join("\n"),
    );
    request.mockImplementation(async () => data());
    expect(
      await manager.startSelfDiagnosis(dir, "GGG", "POE2", { [key]: root }),
    ).toBe(true);
    expect(request.mock.calls.map(([options]) => options.url).sort()).toEqual(
      [
        "Client.exe",
        "PackCheck.exe",
        "PathOfExile.exe",
        "PathOfExile_x64.exe",
      ].map((file) => root + file),
    );
    expect(await fs.readdir(dir)).not.toContain("old.bundle");
  },
);
it("does not treat an unreadable game log as a fresh install", async () => {
  vi.spyOn(fs, "open").mockRejectedValueOnce(
    Object.assign(Error("locked"), { code: "EACCES" }),
  );
  expect(await manager.startSelfDiagnosis(dir, "Kakao Games", "POE2")).toBe(
    false,
  );
  expect(resolveRemote).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});
it("keeps the first queued DLL spelling and deduplicates Windows paths", async () => {
  const file = path.join(dir, "KakaoClient.txt");
  await fs.writeFile(
    file,
    [
      "OPENING",
      "[INFO Client 12] Queue file to download: D3D12/D3D12Core.DLL",
      "[INFO Client 12] Queue file to download: d3d12/d3d12core.dll",
      "[INFO Client 12] Queue file to download: D3D12\\D3D12Core.dll",
      "[ERROR Client 12] Transferred a partial file",
    ].join("\n"),
  );
  expect(
    (await manager["analyzeLog"]("Kakao Games", file, "OPENING"))
      .filesToDownload,
  ).toEqual(["D3D12/D3D12Core.DLL"]);
});
it.each(["1.2.3beta", "1..2", "1.2.", "1"])(
  "rejects incomplete patch revision %s",
  (revision) => {
    const url = "https://primary.kakaogames.com/patch/" + revision + "/";
    expect(LogParser.extractVersion(url)).toBe("unknown");
    expect(() => LogParser.replaceVersion(url, "1.2.4")).toThrow();
  },
);
it("ignores player-quoted patch URLs, markers and files when replaying logs", async () => {
  const marker = "***** KAKAO LOG FILE OPENING *****";
  const log = [
    marker,
    "[INFO Client 12] Web root: https://primary.kakaogames.com/",
    "[INFO Client 12] Queue file to download: actual.bundle",
    "[ERROR Client 12] Transferred a partial file",
    "[INFO Client 12] <Guild> 닉네임: " + marker,
    "[INFO Client 12] #Player: Web root: https://quoted.kakaogames.com/",
    "[INFO Client 12] @From Player: Backup Web root: https://quoted.kakaogames.com/",
    "[INFO Client 12] Player: Queue file to download: quoted.bundle",
    "[INFO Client 12] Player: Transferred a partial file",
  ].join("\n");
  const file = path.join(dir, "KakaoClient.txt");
  await fs.writeFile(file, log);
  expect(await manager["analyzeLog"]("Kakao Games", file, marker)).toEqual({
    webRoot: "https://primary.kakaogames.com/",
    backupWebRoot: null,
    filesToDownload: ["actual.bundle"],
  });
  expect(LogParser.latestWebRoot(log, marker)).toBe("https://primary.kakaogames.com/");
});
it("shares cancellation across commands and prevents writes after cancelling a path lookup", async () => {
  const context = { getConfig: () => true } as never;
  const shared = PatchManager.forContext(context);
  const start = vi.fn(async () => true);
  const pending = shared.withInstallPath(async () => dir, start);
  expect(shared.active).toBe(true);
  const other = PatchManager.forContext(context);
  expect(await other.restoreLocalBackup(dir, target)).toBe(false);
  // Start a fresh lookup and cancel before its first asynchronous result.
  await pending;
  start.mockClear();
  const retry = shared.withInstallPath(async () => dir, start);
  other.cancelPatch();
  expect(await retry).toBe(false);
  expect(start).not.toHaveBeenCalled();
  expect(shared.active).toBe(false);
  expect(await other.withInstallPath(async () => dir, start)).toBe(true);
});
it("reports an unknown path instead of leaving the progress window waiting", async () => {
  expect(await manager.withInstallPath(async () => null, vi.fn())).toBe(false);
  expect(eventBus.emit).toHaveBeenCalledWith(
    expect.anything(),
    expect.anything(),
    expect.objectContaining({
      status: "error",
      error: expect.stringContaining("경로"),
    }),
  );
});
it("rechecks for a new client after resolving the path without counting its own lock", async () => {
  let running = false;
  manager = new PatchManager({
    isLauncherBusy: () => running || manager.active,
  } as never);
  const start = vi.fn(async () => true);
  const attempt = manager.withInstallPath(async () => dir, start);
  running = true;
  expect(await attempt).toBe(false);
  expect(start).not.toHaveBeenCalled();
  expect(manager.active).toBe(false);
  running = false;
  expect(await manager.withInstallPath(async () => dir, start)).toBe(true);
  expect(start).toHaveBeenCalledOnce();
});
it.each([true, false])(
  "rolls back file changes on a locked destination (backups=%s)",
  async (backup) => {
    manager = new PatchManager({ getConfig: () => backup } as never);
    const second = path.join(dir, "second.dll");
    await fs.writeFile(second, "previous");
    request.mockImplementation(async () => data());
    failingRename((_from, to) => to === second);
    await expect(run(["game.exe", "new.dll", "second.dll"])).rejects.toThrow(
      "EBUSY",
    );
    expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
    expect(await fs.readFile(second, "utf8")).toBe("previous");
    expect(
      await fs.readFile(path.join(dir, ".patch_backups/old.exe"), "utf8"),
    ).toBe("backup");
    expect((await fs.readdir(dir)).sort()).toEqual([
      ".patch_backups",
      "game.exe",
      "second.dll",
    ]);
  },
);
it("honors cancellation during the final rename and restores old files", async () => {
  manager["isPatching"] = true;
  request.mockImplementation(async () => data());
  failingRename((_from, to) => {
    if (to === path.join(dir, "second.dll")) manager.cancelPatch();
    return false;
  });
  await expect(run(["game.exe", "second.dll"])).rejects.toThrow("취소");
  expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
  expect((await fs.readdir(dir)).sort()).toEqual([
    ".patch_backups",
    "game.exe",
  ]);
});
it("restores both the prior backup and originals on backup publication failure", async () => {
  request.mockResolvedValueOnce(data());
  failingRename(
    (from, to) =>
      path.basename(from) === "saved" &&
      to === path.join(dir, ".patch_backups"),
  );
  await expect(run()).rejects.toThrow("EBUSY");
  expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
  expect(
    await fs.readFile(path.join(dir, ".patch_backups/old.exe"), "utf8"),
  ).toBe("backup");
});
it("keeps a recoverable copy if a previously replaced file also becomes locked", async () => {
  request.mockImplementation(async () => data());
  failingRename(
    (from, to) =>
      to === path.join(dir, "second.dll") ||
      (to === path.join(dir, "game.exe") &&
        path.basename(path.dirname(from)) === "saved"),
  );
  await expect(run(["game.exe", "second.dll"])).rejects.toThrow("복구 폴더");
  const stage = (await fs.readdir(dir)).find((file) =>
    file.startsWith(".patch_temp-"),
  )!;
  expect(
    await fs.readFile(path.join(dir, stage, "saved/game.exe"), "utf8"),
  ).toBe("old");
});
it("never offers an invalid manifest, empty or truncated backup as a usable legacy version", async () => {
  const folder = path.join(dir, ".patch_backups");
  const manifest = path.join(folder, "backup-info.json");
  expect(await previewPatchBackup(dir, target)).toMatchObject({
    files: ["old.exe"],
    version: "legacy",
  });
  await fs.writeFile(manifest, "{");
  expect(await previewPatchBackup(dir, target)).toBe(false);
  await fs.writeFile(
    manifest,
    JSON.stringify({ files: ["old.exe"], sizes: { "old.exe": 7 } }),
  );
  expect(await previewPatchBackup(dir, target)).toBe(false);
  await fs.writeFile(
    manifest,
    JSON.stringify({
      files: ["old.exe"],
      sizes: { "old.exe": 6 },
      timestamp: "bad",
      version: "1.2.3",
    }),
  );
  const available = await previewPatchBackup(dir, target);
  expect(available).toMatchObject({ version: "1.2.3", files: ["old.exe"] });
  expect(available && Number.isFinite(Date.parse(available.timestamp))).toBe(
    true,
  );
  await fs.unlink(path.join(folder, "old.exe"));
  expect(await previewPatchBackup(dir, target)).toBe(false);
});
it("counts nested legacy files without returning unrelated manifest fields", async () => {
  const folder = path.join(dir, ".patch_backups");
  await fs.mkdir(path.join(folder, "nested"));
  await fs.writeFile(path.join(folder, "nested", "core.dll"), "original");
  await fs.writeFile(path.join(folder, "nested", "other.dll"), "data");
  expect(await previewPatchBackup(dir, target)).toMatchObject({
    files: expect.arrayContaining([
      "old.exe",
      path.join("nested", "core.dll"),
      path.join("nested", "other.dll"),
    ]),
  });
  await fs.writeFile(
    path.join(folder, "backup-info.json"),
    JSON.stringify({
      files: ["old.exe", "nested/core.dll", "nested/other.dll"],
      unexpected: "extra",
    }),
  );
  expect(await previewPatchBackup(dir, target)).not.toHaveProperty(
    "unexpected",
  );
});
it.each([
  ["Kakao Games", "POE1", "diagnosis"],
  ["Kakao Games", "POE2", "forced"],
  ["GGG", "POE1", "forced"],
  ["GGG", "POE2", "diagnosis"],
] as const)(
  "binds a %s %s %s backup to the original target through restore",
  async (serviceId, gameId, operation) => {
    const file = path.join(dir, "Client.exe");
    const requested = { serviceId, gameId };
    await fs.writeFile(file, "original");
    request.mockImplementation(async () => data());
    const webRoot = "https://primary.kakaogames.com/patch/1.2.3/";
    const success =
      operation === "diagnosis"
        ? await manager.startSelfDiagnosis(dir, serviceId, gameId, { webRoot })
        : await manager.forceRestoration(dir, serviceId, gameId, webRoot);
    expect(success).toBe(true);
    const manifest = path.join(dir, ".patch_backups", "backup-info.json");
    expect(JSON.parse(await fs.readFile(manifest, "utf8"))).toMatchObject(
      requested,
    );
    expect(await previewPatchBackup(dir, requested)).toMatchObject({
      files: ["Client.exe"],
    });
    for (const other of [
      { serviceId, gameId: gameId === "POE1" ? "POE2" : "POE1" },
      { gameId, serviceId: serviceId === "GGG" ? "Kakao Games" : "GGG" },
    ] as const) {
      expect(await previewPatchBackup(dir, other)).toBe(false);
      expect(await manager.restoreLocalBackup(dir, other)).toBe(false);
      expect(await fs.readFile(file)).toEqual(binary);
    }
    expect(await manager.restoreLocalBackup(dir, requested)).toBe(true);
    expect(await fs.readFile(file, "utf8")).toBe("original");
  },
);
it.each(["gameId", "serviceId"] as const)(
  "does not interpret a manifest missing only %s as an unlabeled legacy backup",
  async (missing) => {
    await fs.writeFile(
      path.join(dir, ".patch_backups", "backup-info.json"),
      JSON.stringify({ files: ["old.exe"], ...target, [missing]: undefined }),
    );
    expect(await previewPatchBackup(dir, target)).toBe(false);
    expect(await manager.restoreLocalBackup(dir, target)).toBe(false);
    expect(await fs.readdir(dir)).not.toContain("old.exe");
  },
);
it.each(["legacy", "recorded"])(
  "does not offer or restore a zero-byte executable from a %s backup",
  async (kind) => {
    const backup = path.join(dir, ".patch_backups");
    await fs.writeFile(path.join(backup, "game.exe"), "");
    if (kind === "recorded") {
      await fs.writeFile(
        path.join(backup, "backup-info.json"),
        JSON.stringify({
          files: ["old.exe", "game.exe"],
          sizes: { "old.exe": 6, "game.exe": 0 },
        }),
      );
    }
    expect(await previewPatchBackup(dir, target)).toBe(false);
    expect(await manager.restoreLocalBackup(dir, target)).toBe(false);
    expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
  },
);
it("repairs an empty client without discarding the previous usable backup", async () => {
  await fs.truncate(path.join(dir, "game.exe"));
  request.mockResolvedValueOnce(data());
  await run();
  expect(await fs.readFile(path.join(dir, "game.exe"))).toEqual(binary);
  expect(await previewPatchBackup(dir, target)).toMatchObject({
    files: ["old.exe"],
  });
});
it.each(["restore", "save"])(
  "aborts %s if a staged copy is shorter than its source",
  async (operation) => {
    const copy = fs.copyFile;
    vi.spyOn(fs, "copyFile").mockImplementationOnce(
      async (source, target, mode) => {
        await copy(source, target, mode);
        await fs.truncate(target, 1);
      },
    );
    if (operation === "restore") {
      expect(await manager.restoreLocalBackup(dir, target)).toBe(false);
      await expect(fs.stat(path.join(dir, "old.exe"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } else {
      request.mockResolvedValueOnce(data());
      await expect(run()).rejects.toThrow("백업");
    }
    expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
    expect(
      await fs.readFile(path.join(dir, ".patch_backups", "old.exe"), "utf8"),
    ).toBe("backup");
  },
);
it("never reports a partial manual backup restore as success", async () => {
  await fs.writeFile(path.join(dir, ".patch_backups/game.exe"), "restore");
  let count = 0;
  failingRename(
    (from) => path.basename(path.dirname(from)) === "new" && ++count === 2,
  );
  expect(await manager.restoreLocalBackup(dir, target)).toBe(false);
  expect(count).toBe(2);
  expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
  expect((await fs.readdir(dir)).sort()).toEqual([
    ".patch_backups",
    "game.exe",
  ]);
});
it("restores all staged backup files and retains the source", async () => {
  await fs.writeFile(path.join(dir, ".patch_backups/game.exe"), "restore");
  expect(await manager.restoreLocalBackup(dir, target)).toBe(true);
  expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("restore");
  expect(
    await fs.readFile(path.join(dir, ".patch_backups/game.exe"), "utf8"),
  ).toBe("restore");
});
it.each([
  ["malformed", "{"],
  [
    "missing file",
    JSON.stringify({ files: ["old.exe", "game.exe", "gone.dll"] }),
  ],
  ["unlisted file", JSON.stringify({ files: ["old.exe"] })],
  ["duplicate entry", JSON.stringify({ files: ["game.exe", "game.exe"] })],
])(
  "rejects a backup with a %s manifest before replacing any files",
  async (_reason, manifest) => {
    const backup = path.join(dir, ".patch_backups");
    await fs.writeFile(path.join(backup, "game.exe"), "restore");
    await fs.writeFile(path.join(backup, "backup-info.json"), manifest);
    expect(await manager.restoreLocalBackup(dir, target)).toBe(false);
    expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
    expect((await fs.readdir(dir)).sort()).toEqual([
      ".patch_backups",
      "game.exe",
    ]);
    expect(manager.active).toBe(false);
    await fs.writeFile(
      path.join(backup, "backup-info.json"),
      JSON.stringify({
        files: ["old.exe", "game.exe"],
      }),
    );
    expect(await manager.restoreLocalBackup(dir, target)).toBe(true);
    expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe(
      "restore",
    );
  },
);
it("detects a truncated nested file from a new backup and permits retry after repair", async () => {
  const file = "D3D12/core.dll";
  await fs.mkdir(path.join(dir, "D3D12"));
  await fs.writeFile(path.join(dir, file), "original");
  request.mockImplementation(async () => data());
  await run(["game.exe", file]);
  const source = path.join(dir, ".patch_backups", file);
  await fs.truncate(source, 3);
  expect(await manager.restoreLocalBackup(dir, target)).toBe(false);
  expect(await fs.readFile(path.join(dir, "game.exe"))).toEqual(binary);
  expect(await fs.readFile(path.join(dir, file))).toEqual(binary);
  await fs.writeFile(source, "original");
  expect(await manager.restoreLocalBackup(dir, target)).toBe(true);
  expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
  expect(await fs.readFile(path.join(dir, file), "utf8")).toBe("original");
});
it("keeps all originals and prior backup on a short parallel download", async () => {
  request.mockResolvedValueOnce(data()).mockResolvedValueOnce(data(10));
  await expect(run(["game.exe", "second.dll"])).rejects.toThrow("크기");
  expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
  expect(
    await fs.readFile(path.join(dir, ".patch_backups/old.exe"), "utf8"),
  ).toBe("backup");
  expect((await fs.readdir(dir)).sort()).toEqual([
    ".patch_backups",
    "game.exe",
  ]);
});
it.each(["1.2.3", "1.2.4beta", "1..2"])(
  "refuses incompatible backup revision %s",
  async (revision) => {
    request
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(data());
    await expect(
      manager["processDownloads"](
        dir,
        "https://primary.kakaogames.com/patch/1.2.4/",
        ["game.exe"],
        target,
        "https://backup.kakaogames.com/patch/" + revision + "/",
      ),
    ).rejects.toThrow("offline");
    expect(request).toHaveBeenCalledOnce();
    expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
  },
);

it("stops before downloading from a malformed primary revision", async () => {
  await expect(
    manager["processDownloads"](
      dir,
      "https://primary.kakaogames.com/patch/1..2/",
      ["game.exe"],
      target,
    ),
  ).rejects.toThrow("버전");
  expect(request).not.toHaveBeenCalled();
  expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
});

it("still retries on a backup server with the same patch revision", async () => {
  request
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(data());
  await manager["processDownloads"](
    dir,
    "https://primary.kakaogames.com/patch/1.2.3/",
    ["game.exe"],
    target,
    "https://backup.kakaogames.com/patch/1.2.3/",
  );
  expect(request).toHaveBeenCalledTimes(2);
  expect(await fs.readFile(path.join(dir, "game.exe"))).toEqual(binary);
});

it("selects the latest backup root over a previous launch's primary for version discovery", () => {
  const session = "***** KAKAO LOG FILE OPENING *****";
  const first = "Web root: https://old.kakaogames.com/patch/1.2.3/";
  const second = "Backup Web root: https://backup.kakaogames.com/patch/1.2.4/";
  const primary = "Web root: https://new.kakaogames.com/patch/1.2.4/";
  expect(
    LogParser.latestWebRoot([first, session, second].join("\n"), session),
  ).toBe("https://backup.kakaogames.com/patch/1.2.4/");
  expect(
    LogParser.latestWebRoot(
      [first, session, primary, second].join("\n"),
      session,
    ),
  ).toBe("https://new.kakaogames.com/patch/1.2.4/");
});

it("does not silently use an unrelated version for a manual repair", () => {
  const root = "https://primary.kakaogames.com/patch/1.2.3/";
  expect(LogParser.replaceVersion(root, " 1.2.4 ")).toBe(
    "https://primary.kakaogames.com/patch/1.2.4/",
  );
  for (const value of ["unknown", "1..2", "1.2/3", "1.2x"]) {
    expect(() => LogParser.replaceVersion(root, value)).toThrow();
  }
  expect(() => LogParser.replaceVersion("https://primary.kakaogames.com/", "1.2.4")).toThrow();
});

it.each([206, 200])(
  "rejects an unsolicited partial patch with HTTP %d and a matching length",
  async (status) => {
    const chunk = data();
    request.mockResolvedValueOnce({
      ...chunk,
      status,
      headers: {
        ...chunk.headers,
        ...(status === 200 && { "content-range": "bytes 0-1023/2048" }),
      },
    });
    await expect(run()).rejects.toThrow("부분");
    expect(chunk.data.destroyed).toBe(true);
    expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
  },
);
it("does not restore edited bytes of the same length over a patched game", async () => {
  request.mockResolvedValueOnce(data());
  await run();
  const original = path.join(dir, ".patch_backups", "game.exe");
  await fs.writeFile(original, "bad");
  expect(await manager.restoreLocalBackup(dir, target)).toBe(false);
  expect(await fs.readFile(path.join(dir, "game.exe"))).toEqual(binary);
  await fs.writeFile(original, "old");
  expect(await manager.restoreLocalBackup(dir, target)).toBe(true);
  expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
});
it.each([true, false])(
  "closes rejected HTTP streams before retry or cleanup (mirror=%s)",
  async (mirror) => {
    const body = new Readable({ read() {} });
    request
      .mockRejectedValueOnce(
        Object.assign(new Error("HTTP 503"), {
          response: { data: body },
        }),
      )
      .mockImplementationOnce(async () => {
        expect(body.destroyed).toBe(true);
        return data();
      });
    if (mirror) await run(undefined, "https://backup.kakaogames.com/");
    else await expect(run()).rejects.toThrow("HTTP 503");
    expect(body.destroyed).toBe(true);
    expect(await fs.readFile(path.join(dir, "game.exe"))).toEqual(
      mirror ? binary : Buffer.from("old"),
    );
  },
);
it("backs up and replaces even via fallback", async () => {
  request
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(data());
  await run(undefined, "https://backup.kakaogames.com/");
  expect(await fs.readFile(path.join(dir, "game.exe"))).toEqual(binary);
  expect(
    await fs.readFile(path.join(dir, ".patch_backups/game.exe"), "utf8"),
  ).toBe("old");
});
it.each(["game.exe", "client.DLL"])(
  "preserves originals when the server returns a non-PE %s",
  async (file) => {
    const invalid = Buffer.from(binary);
    invalid.write("XX", 64);
    request.mockResolvedValueOnce({
      headers: {},
      data: Readable.from([invalid]),
    });
    await expect(run([file])).rejects.toThrow("형식");
    expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
    expect(await fs.readdir(path.join(dir, ".patch_backups"))).toEqual([
      "old.exe",
    ]);
  },
);
it("does not retry disk errors as network failures", async () => {
  request.mockRejectedValueOnce(Object.assign(new Error(), { code: "ENOSPC" }));
  await expect(run(undefined, "https://backup.kakaogames.com/")).rejects.toThrow("ENOSPC");
  expect(request).toHaveBeenCalledTimes(1);
});
it.each(["header", "table", "section", "certificate"])(
  "retains originals when an HTTP 200 binary ends inside the %s",
  async (part) => {
    const file = Buffer.from(binary);
    if (part === "certificate") {
      file.writeUInt32LE(file.length, 88 + 112 + 4 * 8);
      file.writeUInt32LE(512, 88 + 112 + 4 * 8 + 4);
    }
    const end = { header: 128, table: 351, section: 1023, certificate: 1024 }[
      part
    ];
    request.mockResolvedValueOnce({
      status: 200,
      headers: { "content-length": String(end) },
      data: Readable.from([file.subarray(0, end)]),
    });
    await expect(run()).rejects.toThrow("형식");
    expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
    expect(await fs.readdir(path.join(dir, ".patch_backups"))).toEqual([
      "old.exe",
    ]);
  },
);
it("retries a truncated DLL against the mirror before replacing any files", async () => {
  request
    .mockResolvedValueOnce({
      headers: {},
      data: Readable.from([binary.subarray(0, 900)]),
    })
    .mockResolvedValueOnce(data());
  await run(["client.DLL"], "https://backup.kakaogames.com/");
  expect(request).toHaveBeenCalledTimes(2);
  expect(await fs.readFile(path.join(dir, "client.DLL"))).toEqual(binary);
});
it("rejects escaping filenames before writes", async () => {
  await expect(run(["../game.exe"])).rejects.toThrow("경로");
  expect(request).not.toHaveBeenCalled();
});
it.each(["https://example.com/patch/1.2.3/", "file:///C:/patch/1.2.3/"])(
  "never downloads executables from another server (%s)",
  async (root) => {
    await expect(
      manager["processDownloads"](dir, root, ["game.exe"], target, "https://backup.kakaogames.com/"),
    ).rejects.toThrow("공식 패치 서버");
    expect(request).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(dir, "game.exe"), "utf8")).toBe("old");
  },
);
it("uses HTTPS and ignores an unofficial mirror", async () => {
  request.mockRejectedValue(new Error("offline"));
  await expect(
    manager["processDownloads"](dir, "http://patch.poecdn.com/", ["game.exe"], target, "https://example.com/"),
  ).rejects.toThrow("offline");
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0][0]).toMatchObject({ url: "https://patch.poecdn.com/game.exe" });
  expect(request.mock.calls[0][0].beforeRedirect).toBeTypeOf("function");
});
it("does not replace or restore files through a linked folder", async () => {
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "poe-outside-"));
  try {
    await fs.writeFile(path.join(outside, "client.exe"), "outside");
    await fs.symlink(outside, path.join(dir, "linked"), "junction");
    request.mockImplementation(async () => data());
    await expect(run(["linked/client.exe"])).rejects.toThrow("설치 폴더 밖");

    await fs.rm(path.join(dir, ".patch_backups"), { recursive: true });
    await fs.mkdir(path.join(dir, ".patch_backups/linked"), { recursive: true });
    await fs.writeFile(path.join(dir, ".patch_backups/linked/client.exe"), "backup");
    expect(await manager.restoreLocalBackup(dir, target)).toBe(false);
    expect(await fs.readFile(path.join(outside, "client.exe"), "utf8")).toBe("outside");
    expect(await fs.readdir(outside)).toEqual(["client.exe"]);
  } finally {
    await fs.rm(outside, { recursive: true, force: true });
  }
});
