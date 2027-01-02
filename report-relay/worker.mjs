const RETRY_SECONDS = 60;

// The launcher reads this shape for every failure. It never names the cause in detail.
const fail = (status, { upstream = 0, code = 0, retry } = {}) =>
  Response.json(
    { ok: false, status: upstream, code },
    { status, headers: retry ? { "Retry-After": String(retry) } : {} },
  );

// A missing or failing limiter must not open the relay, nor end in an unhandled error.
async function limited(limiter, key) {
  try {
    if ((await limiter.limit({ key })).success === true) return;
    return fail(429, { retry: RETRY_SECONDS });
  } catch {
    return fail(503, { retry: RETRY_SECONDS });
  }
}

export default {
  async fetch(request, env) {
    if (
      request.method !== "POST" ||
      new URL(request.url).pathname !== "/report"
    )
      return fail(404);
    if (
      !/^https:\/\/discord\.com\/api\/webhooks\/\d+\/[\w.-]+$/.test(
        env.DISCORD_WEBHOOK || "",
      )
    )
      return fail(503);
    if (
      request.headers.get("content-type") !== "application/json" ||
      !request.body
    )
      return fail(415);
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const over = await limited(env.REPORT_LIMIT, ip);
    if (over) return over;
    const reader = request.body.getReader();
    const buf = new Uint8Array(16384);
    let length = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (length + value.length > buf.length) {
          await reader.cancel();
          return fail(413);
        }
        buf.set(value, length);
        length += value.length;
      }
      const { report } = JSON.parse(
        new TextDecoder().decode(buf.subarray(0, length)),
      );
      if (
        typeof report !== "string" ||
        !report.startsWith("Decky POE Launcher ") ||
        report.length > 5200
      )
        return fail(400);
      // Only complete reports count towards the allowance that everyone shares.
      const full = await limited(env.TOTAL_LIMIT, "all");
      if (full) return full;
      const data = new FormData();
      data.append(
        "payload_json",
        JSON.stringify({
          content: "Decky POE Launcher 버그 제보",
          allowed_mentions: { parse: [] },
        }),
      );
      data.append(
        "files[0]",
        new Blob([report], { type: "text/plain;charset=utf-8" }),
        "poe-report.txt",
      );
      const response = await fetch(env.DISCORD_WEBHOOK + "?wait=true", {
        method: "POST",
        headers: {
          "User-Agent": "DiscordBot (https://github.com/sunim87/decky-poe-launcher, 0.1.3)",
        },
        body: data,
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
      }).catch(() => null);
      if (!response?.ok) {
        const detail = await response?.json().catch(() => null);
        const wait = Number(response?.headers.get("Retry-After"));
        return fail(response?.status === 429 ? 429 : 502, {
          upstream: response?.status || 0,
          code: Number.isSafeInteger(detail?.code) ? detail.code : 0,
          retry: response && response.status < 500 && response.status !== 429 ? undefined
            : wait > 0 && wait <= 3600 ? Math.ceil(wait) : RETRY_SECONDS,
        });
      }
      return Response.json({ ok: true });
    } catch {
      return fail(400);
    }
  },
};
