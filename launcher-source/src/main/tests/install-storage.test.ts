import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { getInstallStorage, mediaVolumes } from "../utils/install-storage";

const mocks = vi.hoisted(() => ({ readFile: vi.fn(), statfs: vi.fn(), wine: true }));
vi.mock("node:fs/promises", () => ({ default: mocks }));
vi.mock("../utils/wine", () => ({ isWineEnvironment: () => mocks.wine }));

// Recorded from a running Proton container on a Steam Deck without a card.
const DECK = `524 63 0:75 /newroot / rw,nosuid,nodev,relatime - tmpfs tmpfs rw
529 524 259:8 / /home rw,nosuid,nodev,relatime master:180 - ext4 /dev/nvme0n1p8 rw
530 529 259:8 /deck /home/deck rw,nosuid,nodev,relatime master:180 - ext4 /dev/nvme0n1p8 rw
845 524 0:27 /media /run/media rw,nosuid,nodev,relatime master:14 - tmpfs run rw,mode=755
`;
const row = (mount: string, source: string, device: string, root = "/") =>
  `900 845 ${device} ${root} ${mount} rw,relatime master:9 - ext4 ${source} rw\n`;
const CARD = row("/run/media/deck/SD", "/dev/mmcblk0p1", "179:1");
const space = (bavail: number, blocks = 1000) => ({ bavail, bfree: bavail + 500, blocks, bsize: 4096 });

beforeEach(() => {
  mocks.wine = true;
  mocks.readFile.mockReset().mockResolvedValue(DECK);
  mocks.statfs.mockReset().mockResolvedValue(space(100));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it("lists only the internal drive when no card is mounted", async () => {
  expect(await getInstallStorage()).toEqual([{ label: "내장 저장공간", availableBytes: 409600 }]);
  expect(mocks.statfs.mock.calls).toEqual([["Z:\\home"]]);
});

it("reads each mounted volume separately and returns no path", async () => {
  mocks.readFile.mockResolvedValue(
    DECK + CARD + row("/run/media/Games\\040SSD", "/dev/sda1", "8:1"));
  mocks.statfs.mockImplementation(async (target: string) =>
    space(({ "Z:\\home": 1, "Z:\\run\\media\\deck\\SD": 0, "Z:\\run\\media\\Games SSD": 3 })[target]!));
  expect(await getInstallStorage()).toEqual([
    { label: "내장 저장공간", availableBytes: 4096 },
    { label: "SD 카드 (SD)", availableBytes: 0 },
    { label: "Games SSD", availableBytes: 12288 },
  ]);
});

it("ignores library bind mounts, duplicate devices and folders on the internal drive", () => {
  const labels = (table: string) => mediaVolumes(DECK + table).map(({ label }) => label);
  expect(labels(
    row("/run/media/deck/SD/steamapps", "/dev/mmcblk0p1", "179:1", "/steamapps") + CARD +
    row("/run/media/copy-of-SD", "/dev/mmcblk0p1", "179:1") +
    row("/run/media/internal", "/dev/nvme0n1p8", "259:8", "/deck"),
  )).toHaveLength(1);
  expect(labels(row("/run/media/mmcblk0p1", "/dev/mmcblk0p1", "179:1"))).toEqual(["SD 카드"]);
  // "게임" as the raw UTF-8 bytes the kernel writes.
  const korean = Buffer.from("/run/media/게임").toString("latin1");
  expect(labels(row(korean, "/dev/sda1", "8:1"))).toEqual(["게임"]);
});

it.each([DECK, DECK + row("/run/media/deck/SD", "/dev/sdb1", "8:17"), null])(
  "does not report another drive when a card is removed or replaced during the check", async (after) => {
    mocks.readFile.mockResolvedValueOnce(DECK + CARD);
    if (after === null) mocks.readFile.mockRejectedValueOnce(new Error("EIO"));
    else mocks.readFile.mockResolvedValueOnce(after);
    expect(await getInstallStorage()).toEqual([
      { label: "내장 저장공간", availableBytes: 409600 },
      { label: "SD 카드 (SD)", availableBytes: null },
    ]);
  });

it("keeps unreadable drives apart from full ones", async () => {
  mocks.readFile.mockRejectedValue(new Error("ENOENT"));
  mocks.statfs.mockResolvedValue(space(0, 0));
  expect(await getInstallStorage()).toEqual([
    { label: "내장 저장공간", availableBytes: null },
    { label: "외장 저장공간", availableBytes: null },
  ]);
});

it("never opens a volume name that Wine would read as another folder", async () => {
  mocks.readFile.mockResolvedValue(DECK + row("/run/media/a\\134..\\134b", "/dev/sda1", "8:1"));
  expect((await getInstallStorage())[1].availableBytes).toBeNull();
  expect(mocks.statfs).toHaveBeenCalledExactlyOnceWith("Z:\\home");
});

it("gives up on a stuck card without repeating the blocked call", async () => {
  vi.useFakeTimers();
  mocks.readFile.mockResolvedValue(DECK + CARD);
  let finish!: (value: unknown) => void;
  mocks.statfs.mockImplementation((target: string) => target === "Z:\\home"
    ? Promise.resolve(space(100))
    : new Promise((resolve) => { finish = resolve; }));
  const cardCalls = () => mocks.statfs.mock.calls.filter(([target]) => target !== "Z:\\home").length;
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = getInstallStorage();
    await vi.advanceTimersByTimeAsync(3000);
    expect((await result).map(({ availableBytes }) => availableBytes)).toEqual([409600, null]);
  }
  expect(cardCalls()).toBe(1);
  finish(space(1));
  await vi.advanceTimersByTimeAsync(0);
  mocks.statfs.mockResolvedValue(space(1));
  expect((await getInstallStorage())[1].availableBytes).toBe(4096);
  expect(cardCalls()).toBe(2);
});

it("never shows a replaced card's space for the new card at the same path", async () => {
  vi.useFakeTimers();
  // The same device mounted again also gets a new mount ID.
  for (const next of [row("/run/media/deck/SD", "/dev/mmcblk0p1", "179:9"), CARD.replace("900", "901")]) {
    mocks.statfs.mockClear();
    let finish!: (value: unknown) => void;
    mocks.statfs.mockImplementation((target: string) => target === "Z:\\home"
      ? Promise.resolve(space(100))
      : new Promise((resolve) => { finish = resolve; }));
    const cardCalls = () => mocks.statfs.mock.calls.filter(([target]) => target !== "Z:\\home").length;
    mocks.readFile.mockResolvedValue(DECK + CARD);
    const old = getInstallStorage();
    await vi.advanceTimersByTimeAsync(0);
    mocks.readFile.mockResolvedValue(DECK + next);
    const replaced = getInstallStorage();
    await vi.advanceTimersByTimeAsync(0);
    expect(cardCalls()).toBe(1);
    finish(space(99));
    await vi.advanceTimersByTimeAsync(0);
    expect((await old)[1].availableBytes).toBeNull();
    expect((await replaced)[1].availableBytes).toBeNull();
    mocks.statfs.mockResolvedValue(space(1));
    expect((await getInstallStorage())[1].availableBytes).toBe(4096);
    expect(cardCalls()).toBe(2);
  }
});

it("labels the Windows system drive as a reference value", async () => {
  mocks.wine = false;
  vi.stubEnv("SystemDrive", "D:");
  expect(await getInstallStorage()).toEqual([
    { label: "Windows 시스템 드라이브 D: (참고값)", availableBytes: 409600 },
  ]);
  expect(mocks.statfs).toHaveBeenCalledExactlyOnceWith("D:\\");
  vi.stubEnv("SystemDrive", "\\\\server\\share");
  expect((await getInstallStorage())[0].availableBytes).toBeNull();
  expect(mocks.statfs).toHaveBeenCalledOnce();
});
