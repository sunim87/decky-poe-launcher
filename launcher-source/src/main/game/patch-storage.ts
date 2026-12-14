import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export function storageError(error: unknown, location: string) {
  const code = (error as NodeJS.ErrnoException)?.code;
  const reason =
    code === "ENOSPC" || code === "EDQUOT"
      ? "저장 공간이 부족합니다. 설치 드라이브와 임시 폴더의 여유 공간을 확인해 주세요."
      : code === "EROFS" || code === "EACCES" || code === "EPERM"
        ? "쓰기 권한과 드라이브의 읽기 전용 상태를 확인해 주세요."
        : code === "EBUSY"
          ? "다른 게임이나 패처가 파일을 사용 중인지 확인해 주세요."
          : "저장 장치 연결과 파일 상태를 확인해 주세요.";
  return new Error([reason, location, code || String(error)].join("\n"));
}

// A writable directory alone doesn't guarantee space or access to an existing pack.
export async function probe(dir: string, tag = "") {
  const file = path.join(dir, ".poe-check-" + randomUUID());
  try {
    const handle = await fs.open(file, "wx");
    try {
      await handle.writeFile("1");
      await handle.sync();
    } finally {
      try {
        await handle.close();
      } finally {
        await fs.unlink(file);
      }
    }
    const space = await fs.statfs(dir).catch(() => null);
    if (space && space.blocks > 0 && space.bavail === 0)
      throw Object.assign(new Error(), { code: "ENOSPC" });
    return space ? Math.floor((space.bavail * space.bsize) / 1048576) : null;
  } catch (error) {
    throw storageError(error, tag + dir);
  }
}

export async function checkPatchStorage(dir: string, temp = tmpdir()) {
  const gameMiB = await probe(dir, "[GAME] ");
  const tempMiB = temp === dir ? gameMiB : await probe(temp, "[TEMP] ");
  const pack = path.join(dir, "Content.ggpk");
  try {
    // r+ never creates, truncates or writes to the game's pack.
    await (await fs.open(pack, "r+")).close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw storageError(error, pack);
  }
  return { gameMiB, tempMiB };
}
