import { expect, it } from "vitest";

import { getLogHistory, Logger } from "../utils/logger";

it("bounds retained messages while keeping diagnostic context and entry identity", () => {
  const log = new Logger("test").silent();
  log.log("start" + "x".repeat(1000000) + "end");
  const first = getLogHistory().at(-1)!;
  expect(first.content.length).toBeLessThanOrEqual(16384);
  expect(first.content).toContain("start");
  expect(first.content).toContain("end");
  log.log("next");
  expect(getLogHistory().at(-2)).toBe(first);
  for (let i = 0; i < 90; i++) log.log("a".repeat(8192));
  expect(getLogHistory().reduce((n, e) => n + e.content.length, 0)).toBeLessThanOrEqual(262144);
  for (let i = 0; i < 240; i++) log.log(String(i));
  expect(getLogHistory()).toHaveLength(200);
});
