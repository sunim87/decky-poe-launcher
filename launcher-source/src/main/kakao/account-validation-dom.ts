import { disabledControl, isVisibleElement } from "./visibility-policy";

export const KAKAO_ACCOUNT_VALIDATION_SELECTORS = {
  GGB_NICKNAME: ".kg-ggb__btn--my-info em",
  GGB_LOGIN_BTN: ".kg-ggb__btn--login",
  STATUS_NICKNAME: "#statusBar .statusItem.loggedInStatus .profile-link a",
  STATUS_LOGIN_BTN: "#statusBar .row2.loggedOut a.statusItem",
} as const;

export interface KakaoAccountValidationElements {
  ggbNickname: Element | null;
  ggbLoginBtn: Element | null;
  statusBarNickname: Element | null;
  statusBarLoginBtn: Element | null;
}

export function findKakaoAccountValidationElements(
  root: ParentNode = document,
): KakaoAccountValidationElements {
  // A header can keep the old account panel mounted while switching to
  // the signed-out one. Neither it nor an empty name proves a login.
  const firstVisible = (selector: string, needsText = false) => {
    for (const element of root.querySelectorAll(selector)) {
      if (needsText && !getElementText(element)) continue;
      if (!element.closest(disabledControl) && isVisibleElement(element)) return element;
    }
    return null;
  };
  return {
    ggbNickname: firstVisible(KAKAO_ACCOUNT_VALIDATION_SELECTORS.GGB_NICKNAME, true),
    ggbLoginBtn: firstVisible(KAKAO_ACCOUNT_VALIDATION_SELECTORS.GGB_LOGIN_BTN),
    statusBarNickname: firstVisible(KAKAO_ACCOUNT_VALIDATION_SELECTORS.STATUS_NICKNAME, true),
    statusBarLoginBtn: firstVisible(KAKAO_ACCOUNT_VALIDATION_SELECTORS.STATUS_LOGIN_BTN),
  };
}

export function getElementText(element: Element | null): string | null {
  const text = element?.textContent?.trim();
  return text ? text : null;
}
