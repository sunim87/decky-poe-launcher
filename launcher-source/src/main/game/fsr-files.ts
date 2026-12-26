import { randomUUID, createHash } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";

import { fileHash } from "../utils/file-hash";

export { fileHash };

async function fileInfo(file: string) {
  const info = await fs.lstat(file).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (info && !info.isFile())
    throw new Error("FSR 파일을 확인해 주세요. " + file);
  return info;
}

// Decode complete base64 blocks. Reject internal padding even at a chunk boundary.
export function* backupChunks(data: string) {
  const step = 64 * 1024;
  for (let i = 0; i < data.length; i += step) {
    const part = data.slice(i, i + step);
    const bytes = Buffer.from(part, "base64");
    if ((i + step < data.length && part.includes("=")) || bytes.toString("base64") !== part)
      throw new Error("FSR 복원 정보를 확인해 주세요.");
    yield bytes;
  }
}

// Game settings can be on another drive. Stage each write beside its final
// destination and keep a rollback copy until all related writes succeed.
export class FsrFiles {
  private changes: Array<{
    file: string;
    backup?: string;
    preserve?: boolean;
  }> = [];

  async replace(
    file: string,
    contents: string | Buffer | null | { from: string; sha256: string } | { base64: string; sha256: string },
    preserve = false,
  ) {
    const old = await fileInfo(file);
    if (!old && contents === null) return;
    const backup = old
      ? file + (preserve ? ".user-" : ".poe-old-") + randomUUID()
      : undefined;
    if (contents === null) {
      await fs.rename(file, backup!);
    } else {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = path.join(
        path.dirname(file),
        ".poe-" + randomUUID() + "-" + path.basename(file),
      );
      try {
        if (typeof contents === "string" || Buffer.isBuffer(contents)) {
          await fs.writeFile(tmp, contents, { flag: "wx", mode: old?.mode });
          if ((await fileInfo(tmp))?.size !== Buffer.byteLength(contents))
            throw new Error("FSR 설정 파일 검증 실패: " + path.basename(file));
        } else if ("base64" in contents) {
          await fs.writeFile(tmp, backupChunks(contents.base64), { flag: "wx", mode: old?.mode });
          if ((await fileHash(tmp)) !== contents.sha256)
            throw new Error("FSR 복원 파일 검증 실패: " + path.basename(file));
        } else {
          await fs.copyFile(contents.from, tmp, constants.COPYFILE_EXCL);
          if ((await fileHash(tmp)) !== contents.sha256)
            throw new Error("FSR 설치 파일 검증 실패: " + path.basename(file));
        }
        if (backup) await fs.copyFile(file, backup, constants.COPYFILE_EXCL);
        try {
          if (backup && (await fileInfo(backup))?.size !== old?.size)
            throw new Error("FSR 복원용 백업 검증 실패: " + path.basename(file));
          await fs.rename(tmp, file);
        } catch (e) {
          if (backup) await fs.rm(backup, { force: true }).catch(() => {});
          throw e;
        }
      } finally {
        await fs.rm(tmp, { force: true }).catch(() => {});
      }
    }
    this.changes.push({ file, backup, preserve });
  }

  async commit() {
    for (const { backup, preserve } of this.changes) {
      if (backup && !preserve)
        await fs.rm(backup, { force: true }).catch(() => {});
    }
  }

  async rollback(cause: unknown) {
    const unrestored: string[] = [];
    for (const { file, backup } of this.changes.reverse()) {
      try {
        if (backup) await fs.rename(backup, file);
        else await fs.rm(file, { force: true });
      } catch {
        // Leave the rollback copy in place for manual recovery.
        unrestored.push(backup ?? file);
      }
    }
    if (unrestored.length) {
      throw new Error(
        "FSR 원본 복원 실패. 다음 파일을 확인해 주세요.\n" +
          unrestored.join("\n"),
        { cause },
      );
    }
  }

  // Older versions keep the payload cache even after OFF. Replace only
  // packaged names and preserve unrecognised collisions, including old INIs.
  async installPayload(
    source: string,
    target: string,
    hashes: Record<string, string>,
    hashFile: string,
    oldId?: string,
  ) {
    await fs.mkdir(target, { recursive: true });
    if (!(await fs.lstat(target)).isDirectory())
      throw new Error("FSR 폴더를 확인해 주세요.");
    const list = path.join(target, "hashes.json");
    const prior = (await fileInfo(list))
      ? await fs.readFile(list, "utf8")
      : null;
    const known =
      prior !== null &&
      createHash("sha256").update(prior).digest("hex") === oldId;
    const oldHashes: Record<string, string> = known ? JSON.parse(prior!) : {};
    for (const [name, hash] of Object.entries(hashes)) {
      const parts = name.split(/[\\/]/);
      if (
        parts.some(
          (part) =>
            !part || part === "." || part === ".." || part.includes(":"),
        )
      ) {
        throw new Error("잘못된 FSR 파일 이름 " + name);
      }
      let parent = target;
      for (const part of parts.slice(0, -1)) {
        parent = path.join(parent, part);
        await fs.mkdir(parent, { recursive: true });
        if (!(await fs.lstat(parent)).isDirectory())
          throw new Error("FSR 폴더를 확인해 주세요.");
      }
      const from = path.join(source, name);
      const file = path.join(target, name);
      const current = (await fileInfo(file)) ? await fileHash(file) : null;
      if (current === hash) {
        if ((await fileHash(from)) !== hash)
          throw new Error("FSR 설치 파일 검증 실패: " + name);
        continue;
      }
      // Hash the staged bytes instead of reading the source twice.
      await this.replace(
        file,
        { from, sha256: hash },
        current !== null && oldHashes[name] !== current,
      );
    }
    if (prior !== hashFile) await this.replace(list, hashFile, !known);
  }
}
