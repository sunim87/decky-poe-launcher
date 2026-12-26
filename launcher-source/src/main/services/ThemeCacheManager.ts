import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { app } from "electron";

import {
  ThemeDefinition,
  ThemesRemoteData,
  ThemeAssets,
  AppConfig,
} from "../../shared/types";
import { SUPPORT_URLS } from "../../shared/urls";
import { IService } from "../events/types";
import { getConfig } from "../store";
import { setConfigWithEvent } from "../utils/config-utils";
import { Logger } from "../utils/logger";

const SYNC_INTERVAL_MS = 4 * 60 * 60 * 1000;

function parseThemes(value: unknown): ThemesRemoteData {
  const data = value as ThemesRemoteData;
  const valid = (themes: ThemeDefinition[]) =>
    Array.isArray(themes) &&
    themes.every(
      (t) =>
        typeof t?.id === "string" &&
        !!t.id &&
        !/[\\/:?#]/.test(t.id) &&
        t.id !== "." &&
        t.id !== ".." &&
        typeof t.name === "string" &&
        typeof t.assets?.background === "string" &&
        !!t.assets.background &&
        typeof t.assets.logo === "string" &&
        !!t.assets.logo &&
        Object.values(t.assets).every((v) => typeof v === "string" && !!v) &&
        (!t.startDate || typeof t.startDate === "string") &&
        (!t.endDate || typeof t.endDate === "string"),
    );
  if (!valid(data?.poe1) || !valid(data?.poe2))
    throw new Error("테마 목록 형식을 확인할 수 없습니다.");
  return data;
}

async function replaceCachedFile(file: string, contents: string | Buffer) {
  const temp = file + "." + crypto.randomUUID() + ".tmp";
  try {
    await fs.writeFile(temp, contents, { flag: "wx" });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
  }
}

/**
 * Manages remote theme assets caching in %appdata%
 * Logic: Sync -> Load from Cache -> Fallback
 */
export class ThemeCacheManager implements IService {
  public readonly id = "ThemeCacheManager";
  private logger = new Logger({ type: "THEME_CACHE", typeColor: "#4ec9b0" });
  private themeDir: string;
  private themesData: ThemesRemoteData | null = null;

  // Cache to avoid redundant file system checks and logging
  private lastResolvedThemes: Map<
    string,
    Omit<ThemeDefinition, "assets"> & {
      assets: Record<string, string>;
      isRemote: boolean;
      _assetsHash: string;
    }
  > = new Map();
  private lastAppliedThemeIds: Map<string, string> = new Map();

  constructor() {
    // userData path matches main/store.ts
    const userData = path.join(
      app.getPath("appData"),
      "POE2 Unofficial Launcher",
    );
    this.themeDir = path.join(userData, "themes");
  }

  getThemeDir(): string {
    return this.themeDir;
  }

  private syncing?: Promise<boolean>;
  private readonly pendingAssets = new Map<
    string,
    { theme: ThemeDefinition; ready: Promise<void> }
  >();

  async init(): Promise<void> {
    // Core services are initialized before Electron loads the first window.
    // Only access local metadata here. The main window schedules remote sync.
    await fs.mkdir(this.themeDir, { recursive: true });
    await this.loadThemesFromLocalStorage();
  }

  releaseResolvedThemes() {
    this.lastResolvedThemes.clear();
  }

  async stop(): Promise<void> {
    this.releaseResolvedThemes();
  }

  async syncThemes(force = false): Promise<boolean> {
    try {
      this.syncing ??= this.refresh(force).finally(() => {
        this.syncing = undefined;
      });
      return await this.syncing;
    } catch (error) {
      this.logger.error("Sync failed:", error);
      // Only the manual action has a caller waiting for an actionable result.
      if (force)
        throw new Error(
          "테마를 갱신하지 못했습니다. 연결과 저장 공간을 확인해 주세요.",
          { cause: error },
        );
      return false;
    }
  }

  private async refresh(force: boolean) {
    const settings = getConfig(
      "remoteThemeSettings",
    ) as AppConfig["remoteThemeSettings"];
    const age = Date.now() - (settings?.lastSync ?? 0);
    if (!force && this.themesData && age >= 0 && age < SYNC_INTERVAL_MS)
      return false;

    const headers: Record<string, string> = { "Cache-Control": "no-cache" };
    if (this.themesData && settings?.lastModified)
      headers["If-Modified-Since"] = settings.lastModified;

    const response = await fetch(SUPPORT_URLS.THEMES_JSON, {
      headers,
      signal: AbortSignal.timeout(10000),
    });
    const changed = response.status !== 304;
    if (changed) {
      if (!response.ok) throw new Error("Theme HTTP " + response.status);
      const data = parseThemes(await response.json());
      await replaceCachedFile(
        path.join(this.themeDir, "themes.json"),
        JSON.stringify(data),
      );
      this.themesData = data;
      this.lastResolvedThemes.clear();
    } else if (!this.themesData) {
      throw new Error("No local theme list for 304");
    }

    // A manual selection may have been saved while the response was pending.
    const latest = getConfig(
      "remoteThemeSettings",
    ) as AppConfig["remoteThemeSettings"];
    setConfigWithEvent("remoteThemeSettings", {
      ...latest,
      lastModified: changed
        ? (response.headers.get("Last-Modified") ?? undefined)
        : settings.lastModified,
      lastSync: Date.now(),
    });
    return changed;
  }

  private async loadThemesFromLocalStorage() {
    try {
      const content = await fs.readFile(
        path.join(this.themeDir, "themes.json"),
        "utf8",
      );
      this.themesData ??= parseThemes(JSON.parse(content));
    } catch {
      this.logger.warn("Local themes unavailable; using built-in artwork.");
    }
  }

  /**
   * Robustly parse date strings from themes.json
   */
  private parseThemeDate(dateStr: string, isLocal: boolean): Date {
    if (isLocal) {
      // "YYYY-MM-DD HH:mm:ss" -> Parse as Local
      try {
        const [d, t] = dateStr.split(" ");
        const [y, m, day] = d.split("-").map(Number);
        const [h, min, s] = t.split(":").map(Number);
        return new Date(y, m - 1, day, h, min, s);
      } catch (e) {
        this.logger.error(`Failed to parse local date: ${dateStr}`, e);
        return new Date(0);
      }
    } else {
      // Parse as UTC
      return new Date(dateStr.replace(" ", "T") + "Z");
    }
  }

  /**
   * Find the most appropriate theme based on current time
   */
  private findActiveTheme(themes: ThemeDefinition[]): ThemeDefinition | null {
    const now = new Date();

    const correctlyFiltered = themes.filter((t) => {
      if (!t.startDate) return true; // Default themes without date always match

      const isLocal = !!t.isLocalTime;
      const start = this.parseThemeDate(t.startDate, isLocal);
      const end = t.endDate
        ? this.parseThemeDate(t.endDate, isLocal)
        : new Date(8640000000000000);

      return now >= start && now <= end;
    });

    if (correctlyFiltered.length === 0) return null;

    // Select the one with the latest startDate (Priority)
    return correctlyFiltered.sort((a, b) => {
      const isLocalA = !!a.isLocalTime;
      const isLocalB = !!b.isLocalTime;
      const startA = a.startDate
        ? this.parseThemeDate(a.startDate, isLocalA).getTime()
        : 0;
      const startB = b.startDate
        ? this.parseThemeDate(b.startDate, isLocalB).getTime()
        : 0;
      return startB - startA;
    })[0];
  }

  /**
   * Download assets for a specific theme if missing
   */
  private downloadThemeAssets(
    game: string,
    theme: ThemeDefinition,
    force: boolean,
  ) {
    // Startup, configuration changes and theme:synced can request the same images.
    const key = JSON.stringify([game, theme.id]);
    const previous = this.pendingAssets.get(key);
    if (previous?.theme === theme) return previous.ready;
    const pending = (previous?.ready.catch(() => {}) ?? Promise.resolve())
      .then(() => this.ensureAssets(game, theme, force))
      .finally(() => {
        if (this.pendingAssets.get(key)?.theme === theme)
          this.pendingAssets.delete(key);
      });
    this.pendingAssets.set(key, { theme, ready: pending });
    return pending;
  }

  private async ensureAssets(
    game: string,
    theme: ThemeDefinition,
    force: boolean,
  ) {
    const targetDir = path.join(this.themeDir, game.toLowerCase(), theme.id);
    await fs.mkdir(targetDir, { recursive: true });

    const assets = theme.assets;
    for (const [key, relPath] of Object.entries(assets)) {
      const fileName = path.basename(relPath);
      const localPath = path.join(targetDir, fileName);

      try {
        await fs.access(localPath);

        // Hash check logic
        const serverHash = theme.assetsHashes?.[key as keyof ThemeAssets];
        if (serverHash && !force) {
          const fileBuffer = await fs.readFile(localPath);
          const localHash = crypto
            .createHash("md5")
            .update(fileBuffer)
            .digest("hex")
            .substring(0, 8);

          if (localHash === serverHash) {
            this.logger
              .silent()
              .log(`Asset hash matches, skipping: ${localPath}`);
            continue;
          }
          this.logger.log(
            `Hash mismatch for ${fileName} (${localHash} vs ${serverHash}). Re-downloading...`,
          );
        } else if (!force) {
          // If no hash provided by server, fallback to existence check
          this.logger
            .silent()
            .log(`Asset already exists (no hash provided): ${localPath}`);
          continue;
        }
      } catch {
        // File does not exist, proceed to download
      }

      const url = SUPPORT_URLS.ASSETS_BASE + relPath;
      this.logger.log(`Downloading asset: ${url} -> ${localPath}`);
      const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error("Theme asset HTTP " + response.status);
      const buffer = Buffer.from(await response.arrayBuffer());
      const expected = theme.assetsHashes?.[key as keyof ThemeAssets];
      if (
        !buffer.length ||
        (expected &&
          crypto.createHash("md5").update(buffer).digest("hex").slice(0, 8) !==
            expected)
      ) {
        throw new Error("Theme asset incomplete");
      }
      await replaceCachedFile(localPath, buffer);
    }
  }

  /**
   * Get public URLs for theme assets (for Renderer)
   * Uses file:// protocol or local asset mapping
   */
  async getActiveTheme(game: "POE1" | "POE2", force = false) {
    if (!this.themesData) await this.loadThemesFromLocalStorage();

    const themes =
      game === "POE1" ? this.themesData?.poe1 : this.themesData?.poe2;
    if (!themes) {
      if (this.lastAppliedThemeIds.has(game)) {
        this.logger.log(
          `[Theme] ${game}: No themes data found in cache. Using default fallback.`,
        );
        this.lastAppliedThemeIds.delete(game);
        this.lastResolvedThemes.delete(game);
      }
      return null;
    }

    // Check user selection first
    const settings = getConfig(
      "remoteThemeSettings",
    ) as AppConfig["remoteThemeSettings"];
    const selectedId = settings?.selectedThemes?.[game];

    let activeTheme: ThemeDefinition | null = null;

    if (selectedId && selectedId !== "auto") {
      activeTheme = themes.find((t) => t.id === selectedId) || null;
      // If a selected theme is not found, reset to auto-apply
      if (!activeTheme) {
        this.logger.warn(
          `Selected theme '${selectedId}' for ${game} not found. Resetting to auto-apply.`,
        );
        setConfigWithEvent("remoteThemeSettings", {
          ...settings,
          selectedThemes: {
            ...settings?.selectedThemes,
            [game]: "auto",
          },
        });
      }
    }

    // If no theme is explicitly selected or auto-apply is enabled, find the active theme
    if (!activeTheme || (settings?.autoApply && selectedId === "auto")) {
      activeTheme = this.findActiveTheme(themes);
    }

    if (!activeTheme) {
      if (this.lastAppliedThemeIds.has(game)) {
        this.logger.log(
          `[Theme] ${game}: No active date-matched or selected theme found. Using default fallback.`,
        );
        this.lastAppliedThemeIds.delete(game);
        this.lastResolvedThemes.delete(game);
      }
      return null;
    }

    // 1. Check Memory Cache: If theme ID and its definition haven't changed, return cached result
    const cached = this.lastResolvedThemes.get(game);
    if (!force && cached && cached.id === activeTheme.id) {
      const settingsHash = JSON.stringify(activeTheme);
      if (cached._assetsHash === settingsHash) {
        return cached;
      }
    }

    // Ensure assets are downloaded for the active theme
    // (This handles cases where a theme is manually selected but wasn't pre-cached because it's not the "date-active" one)
    try {
      await this.downloadThemeAssets(game, activeTheme, force);
    } catch (err) {
      this.logger.error(
        `[Theme] ${game}: Failed to download assets for theme '${activeTheme.id}'. Falling back.`,
        err,
      );
      return null;
    }

    // Try to map to local paths
    const assets: Record<string, string> = {};
    const baseDir = path.join(
      this.themeDir,
      game.toLowerCase(),
      activeTheme.id,
    );

    try {
      for (const [key, relPath] of Object.entries(activeTheme.assets)) {
        const fileName = path.basename(relPath);
        const localPath = path.join(baseDir, fileName);
        await fs.access(localPath);

        // Abstract asset URL: asset://[game]/[themeId]/[filename]
        assets[key] =
          `asset://${game.toLowerCase()}/${activeTheme.id}/${fileName}`;
      }

      const result = {
        ...activeTheme,
        assets,
        isRemote: true,
        _assetsHash: JSON.stringify(activeTheme),
      } as Omit<ThemeDefinition, "assets"> & {
        assets: Record<string, string>;
        isRemote: boolean;
        _assetsHash: string;
      };

      // Update memory cache
      this.lastResolvedThemes.set(game, result);

      // Log only on theme change
      if (this.lastAppliedThemeIds.get(game) !== activeTheme.id) {
        this.logger.log(
          `[Theme] ${game}: Successfully applied remote theme '${activeTheme.id}'.`,
        );
        this.lastAppliedThemeIds.set(game, activeTheme.id);
      }

      return result;
    } catch (err) {
      this.logger.error(
        `[Theme] ${game}: Asset resolution failed for theme '${activeTheme.id}', falling back. Error:`,
        err,
      );
      this.lastAppliedThemeIds.delete(game);
      this.lastResolvedThemes.delete(game);
      return null;
    }
  }

  /**
   * Get all themes data
   */
  async getThemes(): Promise<ThemesRemoteData | null> {
    if (!this.themesData) await this.loadThemesFromLocalStorage();
    return this.themesData;
  }
}

export const themeCacheManager = new ThemeCacheManager();
