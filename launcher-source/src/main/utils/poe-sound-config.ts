import * as fsp from "node:fs/promises";
import * as path from "node:path";

import { app } from "electron";

import { withPoe1Settings } from "./poe1-settings";
import { FsrFiles } from "../game/fsr-files";

/**
 * [SteamDeck] PoE1 무음 모드 — 아이템 필터 알림음만 남기고 게임 음향을 꺼서
 * 성능을 끌어올린다.
 *
 * PoE1은 구형 사운드 엔진을 쓰기 때문에 효과음/환경음 채널을 끄면 저사양
 * 기기에서 체감 성능이 크게 오른다. 게임 내 옵션이 아니라
 * 내문서\My Games\Path of Exile\production_Config.ini 의 [SOUND] 섹션을
 * 직접 편집한다. (카카오 클라이언트도 같은 경로를 쓴다)
 *
 * 끌 때 원래 값으로 되돌릴 수 있도록, 덮어쓰기 전 값을 같은 폴더의
 * 백업 파일(JSON)에 저장해 둔다.
 */

const CONFIG_DIR_NAME = "Path of Exile";
const CONFIG_FILE_NAME = "production_Config.ini";
const BACKUP_FILE_NAME = "launcher-quiet-sound-backup.json";
const SOUND_SECTION = "[SOUND]";

// 무음 모드에서 강제할 값. 볼륨 0은 소리만 안 날 뿐 사운드 엔진이 계속
// 처리(믹싱)하지만, false는 채널 처리 자체를 꺼서 실제 성능이 오른다
// (0 → false로 바꾸자 30-40프레임에서 정상 프레임으로 복구된 사례 보고).
// 필터 알림음이 master 볼륨을 타므로 master는 끄지 않고 개별 채널만 끈다.
const QUIET_VALUES: Record<string, string> = {
  sound_effects_volume2: "false",
  ambient_sound_volume2: "false",
  music_volume2: "false",
  dialogue_sound_volume2: "false",
  reverb_enabled2: "false",
  channel_count: "low",
};

// 백업이 없을 때(예: 무음 상태에서 백업 파일이 지워진 경우) 복원할 기본값
const RESTORE_DEFAULTS: Record<string, string> = {
  sound_effects_volume2: "100",
  ambient_sound_volume2: "100",
  music_volume2: "100",
  dialogue_sound_volume2: "50",
  reverb_enabled2: "true",
  channel_count: "high",
};

// 무음 모드를 켤 때 필터음이 실제로 들리도록 보정하는 최소값
const KEEP_AUDIBLE_KEYS = ["master_volume2", "item_filter_sound_volume2"];

type SoundBackup = Record<string, string | null>;

function configDirectory() {
  let documents: string;
  try {
    documents = app.getPath("documents");
  } catch {
    documents = path.join(
      process.env.USERPROFILE ?? "C:\\users\\steamuser",
      "Documents",
    );
  }
  return path.join(documents, "My Games", CONFIG_DIR_NAME);
}

async function readOptional(file: string) {
  try {
    return await fsp.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function readBackup(text: string | null): SoundBackup | null {
  if (text === null) return null;
  const message =
    "POE1 무음 모드 백업을 확인해 주세요. 원본은 변경하지 않았습니다.";
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(message);
  }
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error(message);
  const saved = data as SoundBackup;
  // Previous launchers always recorded all forced channels. The two volume
  // keys are optional because they only need changing when inaudible.
  for (const key of [...Object.keys(QUIET_VALUES), ...KEEP_AUDIBLE_KEYS]) {
    if (!Object.hasOwn(saved, key) && KEEP_AUDIBLE_KEYS.includes(key)) continue;
    const value = saved[key];
    if (value !== null && (typeof value !== "string" || /[\r\n\0]/.test(value)))
      throw new Error(message);
  }
  return saved;
}

function editSound(
  original: string,
  enabled: boolean,
  saved: SoundBackup | null,
) {
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const lines = original.slice(bom.length).split(/\r?\n/);
  const start = lines.findIndex(
    (line) => line.trim().toUpperCase() === SOUND_SECTION,
  );
  const entries = new Map<string, number>();
  for (let i = start + 1; start >= 0 && i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*\[/.test(line)) break;
    const match = /^\s*([A-Za-z0-9_]+)\s*=/.exec(line);
    const key = match?.[1].toLowerCase();
    if (key && !entries.has(key)) entries.set(key, i);
  }

  const backup = saved ?? {};
  const added: string[] = [];
  const removed = new Set<number>();
  for (const key of [...Object.keys(QUIET_VALUES), ...KEEP_AUDIBLE_KEYS]) {
    const index = entries.get(key);
    const previous =
      index === undefined
        ? null
        : lines[index].slice(lines[index].indexOf("=") + 1).trim();
    let value: string | null;
    if (enabled) {
      if (KEEP_AUDIBLE_KEYS.includes(key) && Number(previous) > 0) continue;
      if (!Object.hasOwn(backup, key)) backup[key] = previous;
      value = QUIET_VALUES[key] ?? "100";
    } else if (Object.hasOwn(backup, key)) {
      value = backup[key];
    } else {
      // Without a backup, only reset channels that still have our quiet value.
      if (
        saved ||
        !Object.hasOwn(QUIET_VALUES, key) ||
        previous !== QUIET_VALUES[key]
      )
        continue;
      value = RESTORE_DEFAULTS[key];
    }
    if (previous === value) continue;
    if (value === null) {
      if (index !== undefined) removed.add(index);
    } else if (index === undefined) {
      added.push(key + "=" + value);
    } else {
      lines[index] = lines[index].match(/^[^=]*=\s*/)![0] + value;
    }
  }
  const result = lines.filter((_, index) => !removed.has(index));
  if (start >= 0) {
    result.splice(start + 1, 0, ...added);
  } else if (added.length) {
    if (result.at(-1) === "") result.pop();
    result.push(SOUND_SECTION, ...added, "");
  }
  return { next: bom + result.join(eol), backup };
}

// Save the preference only after the INI is ready. Keep rollback copies
// until the preference is durable, including on OFF and on a failed retry.
export function applyPoe1QuietSound(
  enabled: boolean,
  saveMode?: () => void | Promise<void>,
) {
  return withPoe1Settings(async () => {
    const folder = configDirectory();
    const configPath = path.join(folder, CONFIG_FILE_NAME);
    const backupPath = path.join(folder, BACKUP_FILE_NAME);
    const transaction = new FsrFiles();
    try {
      const original = (await readOptional(configPath)) ?? "";
      const stored = await readOptional(backupPath);
      const { next, backup } = editSound(original, enabled, readBackup(stored));
      const snapshot = JSON.stringify(backup, null, 2);
      if (enabled && stored !== snapshot)
        await transaction.replace(backupPath, snapshot);
      if (original !== next) await transaction.replace(configPath, next);
      if (!enabled && stored !== null)
        await transaction.replace(backupPath, null);
      await saveMode?.();
      await transaction.commit();
    } catch (error) {
      await transaction.rollback(error);
      throw error;
    }
  });
}
