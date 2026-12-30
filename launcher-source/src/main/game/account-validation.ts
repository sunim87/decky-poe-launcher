import { BASE_URLS } from "../../shared/urls";

import type { BrowserWindow } from "electron";

const home = new URL(BASE_URLS["Kakao Games"].POE1);
const validationPage = new URL("#validateLogin", home).href;

// Changing only the fragment won't rerun the preload in either direction.
// Compare canonical URLs, including the root slash.
async function loadAccountPage(
  win: Pick<BrowserWindow, "loadURL">,
  currentUrl: string,
  stillValid: () => boolean,
  target: string,
) {
  if (currentUrl.split("#")[0] === target.split("#")[0]) {
    await win.loadURL("about:blank");
    if (!stillValid()) return;
  }
  await win.loadURL(target);
}

export function loadAccountValidationPage(
  win: Pick<BrowserWindow, "loadURL">,
  currentUrl: string,
  stillValid: () => boolean,
) {
  return loadAccountPage(win, currentUrl, stillValid, validationPage);
}

export function loadManualLoginPage(
  win: Pick<BrowserWindow, "loadURL">,
  currentUrl: string,
  stillValid: () => boolean,
) {
  // Keep the login redirect and its originating page in the same browser flow.
  return loadAccountPage(win, currentUrl, stillValid, home.href);
}
