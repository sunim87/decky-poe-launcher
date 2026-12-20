// @vitest-environment node
// The temporary volume must allow junctions (or symlinks) and hard links.
import {
  mkdtemp,
  mkdir,
  rm,
  symlink,
  writeFile,
  link,
  unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";

import { sameInstallDirectory } from "../utils/install-path";

let root: string;
let first: string;
let second: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "poe-install-"));
  first = join(root, "First");
  second = join(root, "Second");
  await mkdir(first);
  await mkdir(second);
});
afterEach(async () => rm(root, { recursive: true, force: true }));

it("recognizes a linked directory and rechecks a changed mount rather than caching its identity", async () => {
  const alias = join(root, "Library Link");
  await symlink(first, alias, "junction");
  expect(await sameInstallDirectory(alias, first)).toBe(true);
  expect(await sameInstallDirectory(alias, second)).toBe(false);
  await unlink(alias);
  expect(await sameInstallDirectory(alias, first)).toBe(false);
  await symlink(second, alias, "junction");
  expect(await sameInstallDirectory(alias, second)).toBe(true);
  expect(await sameInstallDirectory(alias, first)).toBe(false);
});

it("allows separate installations that share a hard-linked executable", async () => {
  const name = "PathOfExile_KG.exe";
  await writeFile(join(first, name), "client");
  await link(join(first, name), join(second, name));
  expect(await sameInstallDirectory(first, second)).toBe(false);
});
