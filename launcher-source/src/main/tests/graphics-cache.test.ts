// @vitest-environment node
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { graphicsCacheArgs } from "../game/graphics-cache";

const wine = vi.hoisted(() => vi.fn(() => true));
const version = vi.hoisted(() => vi.fn(async () => "1785139158 proton-10.0-4b\n"));
vi.mock("../utils/wine", () => ({ isWineEnvironment: wine }));
vi.mock("node:fs/promises", async (load) => ({
  ...await load<typeof import("node:fs/promises")>(),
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
  await fs.rm(root, { recursive: true, force: true });
});

async function fixture(game: string) {
  const dir = path.join(root, game === "POE1" ? "Path of Exile" : "Path of Exile 2");
  const header = Buffer.alloc(8192);
  for (const offset of [0, 4096]) {
    header.writeUInt32LE(0xbeefc0de, offset + 24);
    header.writeUInt32LE(3, offset + 28);
    header.writeBigUInt64LE(107374182400n, offset + 40);
    header.writeUInt32LE(4096, offset + 48);
  }
  for (const name of ["Pipelines", "Shaders"]) {
    await fs.mkdir(path.join(dir, name), { recursive: true });
    await fs.writeFile(path.join(dir, name, "data.mdb"), header);
  }
  return { file: path.join(dir, "Pipelines", "data.mdb"), header };
}

it.each(["POE1", "POE2"])("recognizes only the affected pair for %s on the tested Proton", async game => {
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
