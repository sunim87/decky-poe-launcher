import * as fs from "node:fs/promises";
import { win32 } from "node:path";

export const normalizePath = (rawPath: string): string => {
  const input = rawPath?.trim();
  if (!input) return "";
  const normalized = win32.normalize(input);
  // D: is drive-relative. Preserve the slash in the drive root.
  return normalized === win32.parse(normalized).root
    ? normalized
    : normalized.replace(/\\+$/, "");
};

export const areSameInstallPath = (left: string | null, right: string | null) =>
  !!left &&
  !!right &&
  normalizePath(left).toLowerCase() === normalizePath(right).toLowerCase();

// Wine may expose one game through a mapped drive and Z:, or via a
// directory link. Compare directories, not hard-linked client executables.
// Only run after a candidate is found. Never carry IDs across remounts.
export async function sameInstallDirectory(
  left: string | null,
  right: string | null,
): Promise<boolean> {
  if (!left || !right) return false;
  if (areSameInstallPath(left, right)) return true;
  if (!win32.isAbsolute(left) || !win32.isAbsolute(right)) return false;
  try {
    const [a, b] = await Promise.all([
      fs.stat(left, { bigint: true }),
      fs.stat(right, { bigint: true }),
    ]);
    if (!a.isDirectory() || !b.isDirectory()) return false;
    if (a.dev && b.dev && a.ino && b.ino)
      return a.dev === b.dev && a.ino === b.ino;
    // Some filesystems provide no usable file ID. Never match two zero IDs.
    const [first, second] = await Promise.all([
      fs.realpath(left),
      fs.realpath(right),
    ]);
    return areSameInstallPath(first, second);
  } catch {
    // A missing SD card for one title must not block the other title.
    return false;
  }
}
