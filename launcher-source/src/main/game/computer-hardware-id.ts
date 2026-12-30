import { randomUUID } from "node:crypto";

import { logger } from "../utils/logger";
import { queryRegistryWithRegExe, writeRegistryWithRegExe } from "../utils/registry";
import { isWineEnvironment } from "../utils/wine";

const KEY = "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\SystemInformation";
const NAME = "ComputerHardwareId";
const REG_TIMEOUT_MS = 1000;

// Serialize simultaneous manual and game handoffs so a second request sees
// the first one's value. Never derive the prefix ID from the host's identity.
let pending = Promise.resolve();

export function ensureComputerHardwareId(isCurrent = () => true): Promise<void> {
  pending = pending.then(async () => {
    if (!isCurrent() || !isWineEnvironment()) return;
    // SteamDeck=1 alone is enough for Wine detection, but not for an HKLM write.
    if (!process.env.WINEPREFIX?.startsWith("/") &&
        !process.env.STEAM_COMPAT_DATA_PATH?.startsWith("/")) return;
    const result = await queryRegistryWithRegExe(KEY, NAME, REG_TIMEOUT_MS);
    if (!isCurrent()) return;
    if (!result.ok) {
      logger.warn("[ComputerHardwareId] Registry read failed, leaving prefix unchanged.");
      return;
    }
    if (result.state === "found") return;

    const written = await writeRegistryWithRegExe(KEY, NAME, `{${randomUUID()}}`, REG_TIMEOUT_MS);
    if (!written) logger.warn("[ComputerHardwareId] Prefix registry write failed.");
  }).catch(() => {
    // Registry errors can contain the command, including the ID.
    logger.warn("[ComputerHardwareId] Could not check prefix identity.");
  });
  return pending;
}
