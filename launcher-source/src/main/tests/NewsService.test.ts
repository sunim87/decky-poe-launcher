import { describe, it, expect, vi, beforeEach, afterEach, Mock } from "vitest";

import { NEWS_REFRESH_INTERVAL } from "../../shared/news-config";
import { NewsService } from "../services/NewsService";

// Mock fetch and electron-store
vi.stubGlobal("fetch", vi.fn());

vi.mock("electron-store", () => {
  return {
    default: class {
      data: Record<string, unknown> = {};
      constructor(options: { defaults?: Record<string, unknown> }) {
        this.data = options.defaults
          ? JSON.parse(JSON.stringify(options.defaults))
          : {};
      }
      get(key: string) {
        return this.data[key];
      }
      set(key: string, value: unknown) {
        this.data[key] = value;
      }
    },
  };
});

describe("NewsService", () => {
  let service: NewsService;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-07T00:00:00.000Z"));
    service = new NewsService();
  });

  afterEach(() => {
    service.stop();
    vi.useRealTimers();
  });

  it("bounds cached HTML by both post count and UTF-8 bytes", () => {
    for (let i = 0; i < 65; i++) {
      vi.advanceTimersByTime(1);
      service["updateCache"](String(i), "post");
    }
    expect(service.getContentFromCache("0")).toBeNull();
    expect(service.getContentFromCache("64")).toBe("post");
    const html = "한".repeat(400000);
    service["updateCache"]("first", html);
    vi.advanceTimersByTime(1);
    service["updateCache"]("second", html);
    expect(service.getContentFromCache("first")).toBeNull();
    expect(service.getContentFromCache("second")).toBe(html);
  });

  const mockForumHtml = (id: string, title: string) => `
    <table class="forumTable">
      <tr class="headerRow"><th>Title</th></tr>
      <tr>
        <td class="title"><a class="title" href="/forum/view-thread/${id}">${title}</a></td>
        <td class="postBy"><div class="post_date">, Jan 01, 2024</div></td>
      </tr>
    </table>
  `;

  const mockNewsFetches = () => {
    (globalThis.fetch as Mock).mockImplementation((url: string) => {
      if (url.includes("notice/list.json")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve([
              {
                title: "Dev Notice",
                url: "https://example.com/notice/dev.md",
                date: "2026-06-07",
                priority: true,
              },
            ]),
        });
      }

      const id = url.includes("2212") ? "patch-1" : "notice-1";
      const title = url.includes("2212") ? "Patch Note" : "Notice";
      return Promise.resolve({
        ok: true,
        text: () => Promise.resolve(mockForumHtml(id, title)),
      });
    });
  };

  it("should fetch news list correctly from GGG", async () => {
    const mockHtml = `
      <table class="forumTable">
        <tr class="headerRow"><th>Title</th></tr>
        <tr>
          <td class="title"><a class="title" href="/forum/view-thread/12345">Test Title</a></td>
          <td class="postBy"><div class="post_date">, Jan 01, 2024</div></td>
        </tr>
      </table>
    `;

    (globalThis.fetch as Mock).mockResolvedValue({
      ok: true,
      text: () => Promise.resolve(mockHtml),
    });

    const items = await service.fetchNewsList("POE2", "GGG", "notice");

    expect(items.length).toBe(1);
    expect(items[0].title).toBe("Test Title");
    expect(items[0].link).toBe(
      "https://www.pathofexile.com/forum/view-thread/12345",
    );
    expect(items[0].id).toBe("12345");
  });

  it("falls back to Kakao maintenance info when forum fetch redirects to inspection", async () => {
    (globalThis.fetch as Mock).mockResolvedValue({
      ok: true,
      url: "https://pathofexile.kakaogames.com/inspection",
      text: () =>
        Promise.resolve(`
          <div class="construction__data">
            <ul>
              <li><div><strong>점검시간</strong><div>2026년 06월 17일 07:00 ~ 06월 17일 10:00</div></div></li>
              <li><div><strong>점검내용</strong><div>카카오게임즈 서비스 전환을 위한 점검</div></div></li>
            </ul>
          </div>
        `),
    });

    const items = await service.fetchNewsList("POE2", "Kakao Games", "notice");

    expect(items).toHaveLength(1);
    expect(items[0].title).toBe("카카오게임즈 점검 안내");
    expect(items[0].link).toBe("https://pathofexile.kakaogames.com/inspection");
    expect(items[0].date).toBe("2026년 06월 17일");
    expect(service.getContentFromCache(items[0].id)).toContain("점검내용");
  });

  it("should fetch post content correctly", async () => {
    const mockHtml = `
      <div class="forumPost">
        <div class="content">This is the <p>patch note</p> content.</div>
      </div>
    `;

    (globalThis.fetch as Mock).mockResolvedValue({
      ok: true,
      text: () => Promise.resolve(mockHtml),
    });

    const content = await service.fetchNewsContent(
      "12345",
      "https://www.pathofexile.com/forum/view-thread/12345",
    );

    expect(content).toContain("This is the <p>patch note</p> content.");
  });

  it("only fetches posts from the official sites or a published list", async () => {
    (globalThis.fetch as Mock).mockClear();
    for (const link of [
      "http://www.pathofexile.com/forum/view-thread/1",
      "https://pathofexile.com.example.com/forum/view-thread/1",
      "https://user@www.pathofexile.com/forum/view-thread/1",
      "https://127.0.0.1/forum/view-thread/1",
      "file:///C:/synthetic.md",
    ])
      expect(await service.fetchNewsContent("x", link)).toContain("불러오는 데 실패");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("stops reading a post that is too large", async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(97);
    let sent = 0;
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({
      pull(controller) { sent++; controller.enqueue(chunk); },
      cancel,
    }));
    (globalThis.fetch as Mock).mockResolvedValue(response);
    expect(await service.fetchNewsContent(
      "large", "https://www.pathofexile.com/forum/view-thread/2",
    )).toContain("불러오는 데 실패");
    expect(sent).toBeLessThan(12);
    expect(cancel).toHaveBeenCalled();
  });

  it("should handle read status correctly", () => {
    service.markAsRead("12345");
    // Just verify no crash
  });

  it("refreshes due forum news and developer notices on one schedule", async () => {
    const onUpdated = vi.fn();
    mockNewsFetches();
    service.init(onUpdated);

    await service.refreshDue({
      game: "POE2",
      service: "GGG",
      reason: "test",
    });

    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    expect(onUpdated).toHaveBeenCalledTimes(1);
    expect(service.getCacheItems("GGG-POE2-notice")[0].title).toBe("Notice");
    expect(service.getCacheItems("GGG-POE2-patch-notes")[0].title).toBe(
      "Patch Note",
    );
    expect(service.getCacheItems("dev-notice")[0].title).toBe("Dev Notice");
    expect(service.getLastUpdatedAt("GGG-POE2-notice")).toBe(Date.now());
    expect(service.getLastUpdatedAt("GGG-POE2-patch-notes")).toBe(Date.now());
    expect(service.getLastUpdatedAt("dev-notice")).toBe(Date.now());

    (globalThis.fetch as Mock).mockClear();
    onUpdated.mockClear();

    await service.refreshDue({
      game: "POE2",
      service: "GGG",
      reason: "not-due",
    });

    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(onUpdated).not.toHaveBeenCalled();

    vi.setSystemTime(new Date(Date.now() + NEWS_REFRESH_INTERVAL));
    const unchangedDueRefresh = await service.refreshDue({
      game: "POE2",
      service: "GGG",
      reason: "due-again",
    });

    expect(unchangedDueRefresh).toBe(false);
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    expect(onUpdated).toHaveBeenCalledTimes(1);
    expect(service.getLastUpdatedAt("GGG-POE2-notice")).toBe(Date.now());
  });

  it("manually refreshes all news sources before the scheduled interval", async () => {
    const onUpdated = vi.fn();
    mockNewsFetches();
    service.init(onUpdated);

    const changed = await service.refreshAllNews();

    expect(changed).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledTimes(9);
    expect(onUpdated).toHaveBeenCalledTimes(1);
    expect(service.getCacheItems("GGG-POE2-notice")[0].title).toBe("Notice");
    expect(service.getCacheItems("GGG-POE2-patch-notes")[0].title).toBe(
      "Patch Note",
    );
    expect(service.getCacheItems("dev-notice")[0].title).toBe("Dev Notice");
    expect(service.getLastUpdatedAt("GGG-POE2-notice")).toBe(Date.now());
    expect(service.getLastUpdatedAt("GGG-POE2-patch-notes")).toBe(Date.now());
    expect(service.getLastUpdatedAt("Kakao Games-POE1-patch-notes")).toBe(
      Date.now(),
    );
    expect(service.getLastUpdatedAt("dev-notice")).toBe(Date.now());

    (globalThis.fetch as Mock).mockClear();
    onUpdated.mockClear();
    vi.setSystemTime(new Date(Date.now() + 1000));

    const unchanged = await service.refreshAllNews();

    expect(unchanged).toBe(false);
    expect(globalThis.fetch).toHaveBeenCalledTimes(9);
    expect(onUpdated).toHaveBeenCalledTimes(1);
    expect(service.getLastUpdatedAt("GGG-POE2-notice")).toBe(Date.now());
    expect(service.getLastUpdatedAt("GGG-POE2-patch-notes")).toBe(Date.now());
    expect(service.getLastUpdatedAt("Kakao Games-POE1-patch-notes")).toBe(
      Date.now(),
    );
    expect(service.getLastUpdatedAt("dev-notice")).toBe(Date.now());
  });

  it("defers due refresh while inactive and runs it when focused again", async () => {
    const onUpdated = vi.fn();
    mockNewsFetches();
    service.init(onUpdated);

    service.setActive(false);
    const refreshedWhileInactive = await service.refreshDue({
      game: "POE2",
      service: "GGG",
      reason: "timer",
    });

    expect(refreshedWhileInactive).toBe(false);
    expect(globalThis.fetch).not.toHaveBeenCalled();

    service.setActive(true, {
      game: "POE2",
      service: "GGG",
      reason: "focus",
    });

    await vi.waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledTimes(3);
      expect(onUpdated).toHaveBeenCalledTimes(1);
    });
  });

  it("suspends the news timer and skips all cache reads during an hour of gameplay", async () => {
    mockNewsFetches();
    const updated = vi.fn();
    service.init(updated);
    const reads = vi.spyOn(service, "getLastUpdatedAt");
    service.setActive(false);
    service.setActive(false);
    await vi.advanceTimersByTimeAsync(2 * NEWS_REFRESH_INTERVAL);
    // Even a timer callback already queued when the window was hidden must stop.
    await service.refreshDue({ game: "POE2", service: "GGG", reason: "timer" });
    expect(reads).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    service.setActive(true, { game: "POE2", service: "GGG", reason: "show" });
    service.setActive(true, { game: "POE2", service: "GGG", reason: "focus" });
    await vi.advanceTimersByTimeAsync(0);
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    expect(updated).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(NEWS_REFRESH_INTERVAL);
    expect(updated).toHaveBeenCalledTimes(2);
  });

  it("does not rearm a stopped service or schedule a timer for a hidden window", () => {
    service.setActive(false);
    service.init(vi.fn());
    expect(vi.getTimerCount()).toBe(0);
    service.stop();
    service.setActive(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("honours explicit forced refreshes while the timer is paused", async () => {
    mockNewsFetches();
    service.init(vi.fn());
    service.setActive(false);
    expect(await service.refreshDue({ force: true })).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(NEWS_REFRESH_INTERVAL);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops automatic retries after hide and releases the fetch lock for resume", async () => {
    const updated = vi.fn();
    service.init(updated);
    (globalThis.fetch as Mock).mockRejectedValue(new Error("offline"));
    const reads = vi.spyOn(service, "getCacheItems");
    const pending = service.refreshDue({ game: "POE2", service: "GGG" });
    await vi.advanceTimersByTimeAsync(10);
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    service.setActive(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(await pending).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    expect(reads).not.toHaveBeenCalled();
    expect(updated).not.toHaveBeenCalled();

    mockNewsFetches();
    service.setActive(true, { game: "POE2", service: "GGG" });
    await vi.advanceTimersByTimeAsync(0);
    expect(globalThis.fetch).toHaveBeenCalledTimes(6);
    expect(updated).toHaveBeenCalledTimes(1);
  });

  it("discards a pending automatic response if the launcher was hidden before parsing", async () => {
    mockNewsFetches();
    const updated = vi.fn();
    service.init(updated);
    const pending = service.refreshDue({ game: "POE2", service: "GGG" });
    service.setActive(false);
    expect(await pending).toBe(false);
    expect(service.getLastUpdatedAt("GGG-POE2-notice")).toBeNull();
    expect(service.getLastUpdatedAt("dev-notice")).toBeNull();
    expect(updated).not.toHaveBeenCalled();
  });

  it("lets an immediate resume replace an aborted fetch without losing its new lock", async () => {
    const updated = vi.fn();
    service.init(updated);
    const responses: Array<() => void> = [];
    (globalThis.fetch as Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          responses.push(() => resolve({ ok: true, json: async () => [] }));
        }),
    );
    const original = service.refreshDue();
    const signal = (globalThis.fetch as Mock).mock.calls[0][1].signal;
    expect(signal.aborted).toBe(false);
    service.setActive(false);
    expect(signal.aborted).toBe(true);
    service.setActive(true);
    expect(responses).toHaveLength(2);
    responses[0]();
    await original;
    await service.refreshDue();
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    responses[1]();
    await vi.advanceTimersByTimeAsync(0);
    expect(updated).toHaveBeenCalledTimes(1);
  });
});
