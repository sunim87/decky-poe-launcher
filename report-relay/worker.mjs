export default {
  async fetch(request, env) {
    const fail = (status) => new Response(null, { status });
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
    if (!(await env.REPORT_LIMIT.limit({ key: ip })).success) return fail(429);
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
        return Response.json({
          ok: false,
          status: response?.status || 0,
          code: Number.isSafeInteger(detail?.code) ? detail.code : 0,
        }, { status: response?.status === 429 ? 429 : 502 });
      }
      return Response.json({ ok: true });
    } catch {
      return fail(400);
    }
  },
};
