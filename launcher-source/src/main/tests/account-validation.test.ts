import { expect, it, vi } from "vitest";

import { loadAccountValidationPage, loadManualLoginPage } from "../game/account-validation";

const target = "https://poe.kakaogames.com/#validateLogin";

it("forces a new manual preload when taking over the validation homepage", async () => {
  const loadURL = vi.fn(async (_url: string) => {});
  await loadManualLoginPage({ loadURL }, target, () => true);
  expect(loadURL.mock.calls).toEqual([["about:blank"], ["https://poe.kakaogames.com/"]]);
});

it("does not override a launch after resetting a previous login page", async () => {
  const loadURL = vi.fn(async (_url: string) => {});
  await loadManualLoginPage({ loadURL }, target, () => false);
  expect(loadURL.mock.calls).toEqual([["about:blank"]]);
});

it("loads a cached login redirect directly when it is a separate page", async () => {
  const loadURL = vi.fn(async (_url: string) => {});
  const redirect = "https://accounts.kakao.com/login";
  await loadManualLoginPage({ loadURL }, target, () => true, redirect);
  expect(loadURL.mock.calls).toEqual([[redirect]]);
});

it.each(["https://poe.kakaogames.com/", "https://poe.kakaogames.com/#autoStart", target])(
  "restarts preload when validation follows %s",
  async (from) => {
    const loadURL = vi.fn(async (_url: string) => {});
    await loadAccountValidationPage({ loadURL }, from, () => true);
    expect(loadURL.mock.calls).toEqual([["about:blank"], [target]]);
  },
);

it("does not navigate back to validation after a new launch takes ownership", async () => {
  const loadURL = vi.fn(async (_url: string) => {});
  await loadAccountValidationPage({ loadURL }, target, () => false);
  expect(loadURL.mock.calls).toEqual([["about:blank"]]);
});

it("loads validation directly for a fresh window", async () => {
  const loadURL = vi.fn(async (_url: string) => {});
  await loadAccountValidationPage({ loadURL }, "", () => true);
  expect(loadURL.mock.calls).toEqual([[target]]);
});
