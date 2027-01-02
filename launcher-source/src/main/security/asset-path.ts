import { fileURLToPath } from "node:url";

import { inside } from "./url-policy";

/** Map asset://[game]/[themeId]/[filename] into the theme folder. */
export function themeAssetPath(raw: string, themeDir: string) {
  if (!URL.canParse(raw)) return;
  const url = new URL(raw);
  if (url.protocol !== "asset:" || !/^[\w-]+$/.test(url.hostname)) return;
  try {
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    const gameDir = inside(themeDir, url.hostname);
    return gameDir && inside(gameDir, relative);
  } catch {
    return; // Malformed percent encoding.
  }
}

/** Files the theme code may hash: installed themes and bundled assets. */
export function hashCandidates(raw: string, themeDir: string, roots: string[]) {
  if (raw.startsWith("asset:")) {
    const file = themeAssetPath(raw, themeDir);
    return file ? [file] : [];
  }
  const found: string[] = [];
  if (raw.startsWith("file:")) {
    let file: string;
    try {
      file = fileURLToPath(raw.split(/[?#]/, 1)[0]);
    } catch {
      return found;
    }
    for (const root of roots) {
      const match = inside(root, file);
      if (match && !found.includes(match)) found.push(match);
    }
    return found;
  }
  // Vite emits "/src/renderer/…" in development and "./assets/…" in a build.
  const relative = raw.split(/[?#]/, 1)[0].replace(/^\/+/, "");
  if (!relative || /^[a-z][a-z\d+.-]*:/i.test(relative)) return found;
  for (const root of roots) {
    const match = inside(root, relative);
    if (match && !found.includes(match)) found.push(match);
  }
  return found;
}
