// @vitest-environment node
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { it, expect } from "vitest";

import { checkPatchStorage, storageError } from "../game/patch-storage";

it("preserves pack contents and cleans both directories", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "poe-test-"));
  try {
    const game = path.join(root, "Path of Exile");
    await fs.mkdir(game);
    await checkPatchStorage(game, root);
    expect(await fs.readdir(game)).toEqual([]);
    const pack = path.join(game, "Content.ggpk");
    await fs.writeFile(pack, "original");
    await checkPatchStorage(game, root);
    expect(await fs.readFile(pack, "utf8")).toBe("original");
    expect(await fs.readdir(root)).toEqual(["Path of Exile"]);
    await expect(
      checkPatchStorage(game, path.join(root, "missing")),
    ).rejects.toThrow("missing");
    expect(await fs.readdir(game)).toEqual(["Content.ggpk"]);
  } finally {
    await fs.rm(root, { recursive: true });
  }
});
it.each(["ENOSPC", "EDQUOT", "EROFS", "EPERM", "EACCES", "EBUSY"])(
  "identifies %s and the affected location",
  (code) => {
    const message = storageError({ code }, "GameFolder").message;
    expect(message).toContain(code);
    expect(message).toContain("GameFolder");
  },
);
