import fs from "node:fs/promises";

import { isWineEnvironment } from "./wine";

import type { InstallStorage } from "../../shared/types";

const MOUNTS = "Z:\\proc\\self\\mountinfo";
const TIMEOUT = 3000;
const pending = new Map<string, { mount: string; query: Promise<number | null> }>();

// A failing card can leave statfs stuck in a worker thread. Share that call
// instead of taking another thread each time the dialog is opened. Another card
// at the same path waits for it too, but must not show the old card's space.
function available(target: string, mount = "") {
  const current = pending.get(target);
  if (current && current.mount !== mount) return Promise.resolve(null);
  let query = current?.query;
  if (!query) {
    query = fs.statfs(target)
      .then(({ bavail, blocks, bsize }) => {
        const bytes = bavail * bsize;
        return blocks > 0 && Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
      })
      .catch(() => null)
      .finally(() => pending.delete(target));
    pending.set(target, { mount, query });
  }
  let timer: NodeJS.Timeout;
  return Promise.race([
    query,
    new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), TIMEOUT); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Removable volumes really mounted under /run/media (directly or per user).
 * An unplugged volume can leave its folder behind, and statfs on that folder
 * reports another drive, so the mount table decides instead of readdir.
 */
export function mediaVolumes(table: string) {
  const mounts = new Map<string, { row: string; device: string; source: string }>();
  for (const row of table.split("\n")) {
    const [, , device, , mount] = row.split(" ", 5);
    if (!mount) continue;
    // A later row covers an earlier mount at the same place.
    mounts.set(
      mount.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8))),
      { row, device, source: row.split(" - ")[1]?.split(" ")[1] ?? "" },
    );
  }
  const seen = new Set([mounts.get("/home")?.device]);
  const volumes: { mount: string; row: string; label: string }[] = [];
  // Parents first: Proton also bind-mounts folders inside a library.
  for (const [mount, { row, device, source }] of [...mounts].sort(([a], [b]) => a.length - b.length)) {
    if (!/^\/run\/media\/[^/]+(?:\/[^/]+)?$/.test(mount) || !source.startsWith("/dev/") || seen.has(device)) continue;
    seen.add(device);
    // mountinfo is read as latin1 so that octal escapes and raw UTF-8 bytes agree.
    const path = Buffer.from(mount, "latin1").toString("utf8");
    const name = path.slice(path.lastIndexOf("/") + 1);
    const card = source.startsWith("/dev/mmcblk");
    volumes.push({
      mount: path, row,
      label: !card ? name : /^mmcblk\d/.test(name) ? "SD 카드" : `SD 카드 (${name})`,
    });
  }
  return volumes;
}

// Wine reads these names differently, which could open another folder.
// eslint-disable-next-line no-control-regex
const unsafeName = /[\\:*?"<>|\x00-\x1f]|[. ](?:\/|$)/;

/** Read-only. Returns labels and sizes, never a path, and takes none. */
export async function getInstallStorage(): Promise<InstallStorage[]> {
  if (!isWineEnvironment()) {
    const drive = process.env.SystemDrive ?? "";
    const known = /^[a-z]:$/i.test(drive);
    return [{
      label: `Windows 시스템 드라이브${known ? ` ${drive.toUpperCase()}` : ""} (참고값)`,
      availableBytes: known ? await available(drive + "\\") : null,
    }];
  }
  const readMounts = () => fs.readFile(MOUNTS, "latin1").catch(() => null);
  const [table, internal] = await Promise.all([readMounts(), available("Z:\\home")]);
  const volumes = table ? mediaVolumes(table) : [];
  const sizes = await Promise.all(volumes.map(({ mount, row }) =>
    unsafeName.test(mount) ? null : available("Z:" + mount.replaceAll("/", "\\"), row)));
  // A volume removed during the check would report the drive underneath it.
  const after = volumes.length ? mediaVolumes((await readMounts()) ?? "") : [];
  return [
    { label: "내장 저장공간", availableBytes: internal },
    ...volumes.map(({ row, label }, index) => ({
      label,
      availableBytes: after.some((volume) => volume.row === row) ? sizes[index] : null,
    })),
    ...(table ? [] : [{ label: "외장 저장공간", availableBytes: null }]),
  ];
}
