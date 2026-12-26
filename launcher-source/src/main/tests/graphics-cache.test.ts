// @vitest-environment node
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { graphicsCacheArgs } from "../game/graphics-cache";
import { LogParser } from "../utils/LogParser";

const wine = vi.hoisted(() => vi.fn(() => true));
const version = vi.hoisted(() => vi.fn(async () => "1785139158 proton-10.0-4b\n"));
vi.mock("../utils/wine", () => ({ isWineEnvironment: wine }));
vi.mock("node:fs/promises", async (load) => ({
  ...await load<typeof fs>(),
  readFile: version,
}));

let root: string;
let env: NodeJS.ProcessEnv;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "poe-lmdb-"));
  env = { LOCALAPPDATA: root, POE_PROTON_PATH: "/tools/Proton 10.0/proton" };
  version.mockClear();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function fixture(game: string, size = 107374182400n) {
  const dir = path.join(root, game === "POE1" ? "Path of Exile" : "Path of Exile 2");
  const header = Buffer.alloc(8192);
  for (const offset of [0, 4096]) {
    header.writeUInt32LE(0xbeefc0de, offset + 24);
    header.writeUInt32LE(3, offset + 28);
    header.writeBigUInt64LE(size, offset + 40);
    header.writeUInt32LE(4096, offset + 48);
  }
  for (const name of ["Pipelines", "Shaders"]) {
    await fs.mkdir(path.join(dir, name), { recursive: true });
    await fs.writeFile(path.join(dir, name, "data.mdb"), header);
  }
  return { file: path.join(dir, "Pipelines", "data.mdb"), dir, header };
}

it.each(["POE1", "POE2"])("recognizes the affected pair for %s on the tested Proton", async game => {
  const { file, header } = await fixture(game);
  const before = await fs.stat(file);
  expect(await graphicsCacheArgs(game, env)).toEqual(["--no-lmdb"]);
  expect(version).toHaveBeenCalledWith("Z:\\tools\\Proton 10.0\\version", "utf8");
  expect(await graphicsCacheArgs(game, env)).toEqual(["--no-lmdb"]);
  expect((await fs.stat(file)).mtimeMs).toEqual(before.mtimeMs);
  expect((await fs.open(file, "r").then(async h => {
    try { return await h.readFile(); } finally { await h.close(); }
  })).equals(header)).toBe(true);
  expect(await graphicsCacheArgs(game === "POE1" ? "POE2" : "POE1", env)).toEqual([]);
});

it.each(["Shaders", "Pipelines"])("accepts one exact match when %s is missing or empty", async name => {
  const { dir } = await fixture("POE2");
  const file = path.join(dir, name, "data.mdb");
  await fs.truncate(file);
  expect(await graphicsCacheArgs("POE2", env)).toEqual(["--no-lmdb"]);
  await fs.unlink(file);
  expect(await graphicsCacheArgs("POE2", env)).toEqual(["--no-lmdb"]);
  await fs.rmdir(path.dirname(file));
  expect(await graphicsCacheArgs("POE2", env)).toEqual(["--no-lmdb"]);
});

it("allows an unreadable peer but keeps defaults on unrelated I/O errors", async () => {
  await fixture("POE2");
  const open = vi.spyOn(fs, "open");
  open.mockRejectedValueOnce({ code: "EACCES" });
  expect(await graphicsCacheArgs("POE2", env)).toEqual(["--no-lmdb"]);
  open.mockRejectedValueOnce({ code: "EIO" });
  expect(await graphicsCacheArgs("POE2", env)).toEqual([]);
});

it("does not follow a linked cache or log directory", async () => {
  const { dir, file } = await fixture("POE2");
  const logs = await writeLog(deniedPair(dir));
  // Windows sandboxes can deny creating a real junction.
  const lstat = fs.lstat;
  const link = await lstat(dir);
  vi.spyOn(link, "isDirectory").mockReturnValue(false);
  vi.spyOn(link, "isSymbolicLink").mockReturnValue(true);
  let linkedDir = path.dirname(file);
  vi.spyOn(fs, "lstat").mockImplementation(async target =>
    target === linkedDir ? link : lstat(target)
  );
  expect(await graphicsCacheArgs("POE2", env, root, "Kakao")).toEqual([]);

  linkedDir = path.dirname(logs);
  await fs.truncate(file);
  await fs.truncate(path.join(dir, "Shaders", "data.mdb"));
  expect(await graphicsCacheArgs("POE2", env, root, "Kakao")).toEqual([]);
});

it("recognizes LMDB headers read in fragments without modifying the files", async () => {
  const { file, header } = await fixture("POE2");
  const open = fs.open;
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    const read = handle.read.bind(handle);
    vi.spyOn(handle, "read").mockImplementationOnce((...parameters: unknown[]) => {
      parameters[2] = 700;
      return Reflect.apply(read, handle, parameters);
    });
    return handle;
  });
  expect(await graphicsCacheArgs("POE2", env)).toEqual(["--no-lmdb"]);
  vi.restoreAllMocks();
  const handle = await fs.open(file, "r");
  try { expect(await handle.readFile()).toEqual(header); } finally { await handle.close(); }
});

it("keeps defaults on native, unverified or opted out installs", async () => {
  await fixture("POE2");
  wine.mockReturnValueOnce(false);
  expect(await graphicsCacheArgs("POE2", env)).toEqual([]);
  expect(await graphicsCacheArgs("POE2", { ...env, POE_LMDB_MODE: "native" })).toEqual([]);
  expect(await graphicsCacheArgs("POE2", {})).toEqual([]);
  expect(version).not.toHaveBeenCalled();
  version.mockResolvedValueOnce("123 proton-experimental-11");
  expect(await graphicsCacheArgs("POE2", env)).toEqual([]);
  version.mockRejectedValueOnce(new Error("EACCES"));
  expect(await graphicsCacheArgs("POE2", env)).toEqual([]);
});

it("does not touch new, populated, truncated or unrelated databases", async () => {
  expect(await graphicsCacheArgs("POE1", env)).toEqual([]);
  const { file, header } = await fixture("POE1");
  await fs.appendFile(file, Buffer.alloc(4096));
  expect(await graphicsCacheArgs("POE1", env)).toEqual([]);
  await fs.writeFile(file, header.subarray(0,4096));
  expect(await graphicsCacheArgs("POE1", env)).toEqual([]);
  for (const index of [24, 28, 44, 49, 4096+24, 4096+44]) {
    const changed = Buffer.from(header);
    changed[index] ^= 1;
    await fs.writeFile(file, changed);
    expect(await graphicsCacheArgs("POE1", env)).toEqual([]);
  }
});

function deniedPair(dir: string) {
  return ["Pipelines", "Shaders"].map(name =>
    "2026/12/16 18:20:03 123 abc [CRIT Client 42] Failed to open LMDB environment at " +
    path.join(dir, name) + ". Error: Access denied."
  );
}

async function writeLog(lines: string[], name = "KakaoClient.txt") {
  const dir = path.join(root, "logs");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  await fs.writeFile(file, lines.join("\r\n"));
  return file;
}

it.each([
  ["POE1", "GGG", "Client.txt"],
  ["POE2", "Kakao", "KakaoClient.txt"],
] as const)("checks one bounded %s %s log tail for a different reservation size", async (game, channel, name) => {
  const { dir } = await fixture(game, 64n * 1024n ** 3n);
  const [a, b] = deniedPair(dir);
  const file = await writeLog(["***** LOG FILE OPENING *****", a, b.replace("CRIT", "WARN").slice(0, -1)], name);
  const read = vi.spyOn(LogParser, "readLastPart");
  expect(await graphicsCacheArgs(game, env, root, channel)).toEqual(["--no-lmdb"]);
  expect(read).toHaveBeenCalledExactlyOnceWith(file, 256 * 1024);
  expect(await graphicsCacheArgs(game, env, root, channel === "Kakao" ? "GGG" : "Kakao")).toEqual([]);
});

it("requires both exact denials from the same latest client and default path", async () => {
  const { dir, file } = await fixture("POE2");
  await fs.truncate(file);
  await fs.truncate(path.join(dir, "Shaders", "data.mdb"));
  const [a, b] = deniedPair(dir);
  for (const lines of [
    [a, a],
    [a, b.replace("Access denied", "Disk full")],
    [a, b.replace("Client 42", "Client 43")],
    [a, b.replace("Failed", "#Player: Failed")],
    [a, b.replace("Path of Exile 2", "Path of Exile")],
    deniedPair(path.join(root, "other", "Path of Exile 2")),
    [a, b, "***** KAKAO LOG FILE OPENING *****"],
    [a, b, "[INFO Client 42] Web root: new"],
    [a, b, "[INFO Client 43] Starting"],
    [a, b, "[DEBUG Client 43] Starting"],
    [a, b, "x".repeat(256 * 1024)],
  ]) {
    await writeLog(lines);
    expect(await graphicsCacheArgs("POE2", env, root, "Kakao")).toEqual([]);
  }
  await writeLog([a.replace("CRIT", "ERROR"), b.replace("CRIT", "INFO").replaceAll("\\", "/")]);
  expect(await graphicsCacheArgs("POE2", env, root, "Kakao")).toEqual(["--no-lmdb"]);
});

it("keeps an established file cache across launches without modifying LMDB", async () => {
  const { dir, file, header } = await fixture("POE2", 64n * 1024n ** 3n);
  const check = () => graphicsCacheArgs("POE2", env, root, "Kakao");
  const previous = deniedPair(dir);
  const open = "***** KAKAO LOG FILE OPENING *****";
  const shader = "[INFO Client 73] [SHADER] LMDB Cache: OFF";
  const entity = "[INFO Client 73] [ENTITY2] LMDB Cache OFF";
  await writeLog(previous);
  version.mockResolvedValueOnce("proton-10.0-4b\n");
  expect(await check()).toEqual(["--no-lmdb"]);
  await writeLog([...previous, open, shader, entity]);
  expect(await check()).toEqual(["--no-lmdb"]);
  await writeLog([shader, entity, "[INFO Client 73] #Player: " + open]);
  expect(await check()).toEqual(["--no-lmdb"]);
  for (const lines of [
    [shader, shader],
    [shader, entity.replace("73", "84")],
    [shader, entity.replace("OFF", "ON")],
    [shader, entity, shader.replace("OFF", "ON")],
    [shader, entity.replace("[ENTITY2]", "#Player: [ENTITY2]")],
  ]) {
    await writeLog([...previous, open, ...lines]);
    expect(await check()).toEqual([]);
  }
  expect((await fs.open(file, "r").then(async h => {
    try { return await h.readFile(); } finally { await h.close(); }
  })).equals(header)).toBe(true);
  await writeLog([shader, entity]);
  await fs.appendFile(file, Buffer.alloc(4096));
  expect(await check()).toEqual([]);
});

it("skips log reads on decisive headers, fresh installs, native opt-out or unverified runtimes", async () => {
  const { dir, file, header } = await fixture("POE2");
  await writeLog(deniedPair(dir));
  const read = vi.spyOn(LogParser, "readLastPart");
  const check = (settings = env) => graphicsCacheArgs("POE2", settings, root, "Kakao");
  expect(await check()).toEqual(["--no-lmdb"]);
  await fs.appendFile(file, Buffer.alloc(4096));
  expect(await check()).toEqual([]);
  header[24] ^= 1;
  await fs.writeFile(file, header);
  expect(await check()).toEqual([]);
  await fs.truncate(file);
  await fs.truncate(path.join(dir, "Shaders", "data.mdb"));
  expect(await check({ ...env, POE_LMDB_MODE: "native" })).toEqual([]);
  wine.mockReturnValueOnce(false);
  expect(await check()).toEqual([]);
  version.mockResolvedValueOnce("123 proton-experimental-11");
  expect(await check()).toEqual([]);
  await fs.unlink(file);
  await fs.unlink(path.join(dir, "Shaders", "data.mdb"));
  expect(await check()).toEqual([]);
  expect(read).not.toHaveBeenCalled();
});

it("closes the log and keeps native settings if a read fails during launch", async () => {
  const { dir } = await fixture("POE2", 64n * 1024n ** 3n);
  const file = await writeLog(deniedPair(dir));
  const io = (await import("node:fs/promises")).default;
  const open = io.open;
  const handle = await open(file, "r");
  const close = vi.spyOn(handle, "close");
  vi.spyOn(handle, "read").mockRejectedValueOnce(new Error("busy"));
  vi.spyOn(io, "open").mockImplementation((p, ...args) =>
    p === file ? Promise.resolve(handle) : open(p, ...args),
  );
  try {
    expect(await graphicsCacheArgs("POE2", env, root, "Kakao")).toEqual([]);
    expect(close).toHaveBeenCalledOnce();
  } finally {
    if (!close.mock.calls.length) await handle.close();
  }
});
