import { DEFAULT_CONFIG } from "./config";

import type { AppConfig } from "./types";

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isText = (value: unknown, limit = 1024) =>
  typeof value === "string" && value.length <= limit && !value.includes("\0");
const oneOf = (...values: unknown[]) => (value: unknown) => values.includes(value);
const scale = (value: unknown) =>
  typeof value === "number" && value >= 50 && value <= 150;
const games = ["POE1", "POE2"];
const services = ["Kakao Games", "GGG"];

// A record of game-specific values for each service.
const perGame = (valid: (value: unknown) => boolean) => (value: unknown) =>
  isObject(value) && Object.entries(value).every(([service, entry]) =>
    services.includes(service) && isObject(entry) &&
    Object.entries(entry).every(([game, item]) => games.includes(game) && valid(item)));

const rules: Record<string, (value: unknown) => boolean> = {
  activeGame: oneOf(...games),
  serviceChannel: oneOf(...services),
  closeAction: oneOf("minimize", "close"),
  newsOpenMode: oneOf("inline", "modal"),
  processWatchMode: oneOf("resource-saving", "always-on"),
  frameGenerationMode: oneOf("", "off", "lsfg", "mako"),
  lsfgMultiplier: oneOf("2", "3", "4"),
  resolutionMode: oneOf("1440x960", "1080x720", "fullscreen"),
  fontScaleNoto: scale,
  fontScaleSpoqa: scale,
  fontMutationSchema: (value) => Number.isSafeInteger(value) && Number(value) >= 0,
  gggAccountId: (value) => value === null || isText(value),
  themeCache: (value) => isObject(value) && Object.entries(value).every(
    ([game, theme]) => games.includes(game) && isObject(theme) &&
      ["text", "accent", "footer", "hash"].every((key) => isText(theme[key])) &&
      // Small bundled images are embedded as data URLs.
      (theme.assetPath === undefined || isText(theme.assetPath, 64 * 1024))),
  remoteThemeSettings: (value) => isObject(value) && typeof value.autoApply === "boolean" &&
    isObject(value.selectedThemes) && Object.entries(value.selectedThemes).every(
      ([game, theme]) => games.includes(game) && isText(theme)) &&
    (value.lastSync === undefined || Number.isFinite(value.lastSync)) &&
    (value.lastModified === undefined || isText(value.lastModified)),
  gameInstallPaths: perGame((path) => isText(path, 4096)),
  gameInstallPathConflictResolutions: perGame((item) => item === null ||
    (isObject(item) && isText(item.configPath, 4096) && isText(item.registryPath, 4096) &&
      Number.isFinite(item.resolvedAt))),
  knownGameVersions: (value) => isObject(value) && Object.values(value).every((item) =>
    isObject(item) && isText(item.version) && isText(item.webRoot, 4096) && Number.isFinite(item.timestamp)),
  patchReservations: (value) => Array.isArray(value) && value.length <= 1000 && value.every((item) =>
    isObject(item) && isText(item.id) && games.includes(String(item.gameId)) &&
    services.includes(String(item.serviceId)) && isText(item.targetTime) &&
    Number.isFinite(Date.parse(String(item.targetTime)))),
  appliedFonts: (value) => isObject(value) && Object.values(value).every((id) => isText(id)),
};

export const isConfigKey = (key: unknown): key is string =>
  typeof key === "string" &&
  (key === "kakaoAccountId" || Object.hasOwn(rules, key) || Object.hasOwn(DEFAULT_CONFIG, key));

/** Check a value sent by the launcher UI before it replaces the saved one. */
export function isConfigValue(key: string, value: unknown) {
  if (Object.hasOwn(rules, key)) return rules[key](value);
  const current = DEFAULT_CONFIG[key as keyof AppConfig];
  if (typeof current === "boolean") return typeof value === "boolean";
  return typeof current === "string" && isText(value);
}
