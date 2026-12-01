import { describe, it, expect, vi } from "vitest";
import { buildEntry, redact, installCorrelationFetch, getTraceId, CORRELATION_HEADER } from "../../src/utils/logger";

describe("frontend logger", () => {
  it("builds structured entries with traceId and redaction", () => {
    const e = buildEntry("info", "hi a@b.com", { action: "x", apiKey: "k" });
    expect(e).toMatchObject({ level: "info", action: "x", traceId: getTraceId(), apiKey: "[REDACTED]" });
    expect(e.message).toBe("hi [REDACTED_EMAIL]");
    expect(typeof e.timestamp).toBe("string");
  });
  it("redacts nested secrets", () => {
    expect(redact({ a: { token: "t" } })).toEqual({ a: { token: "[REDACTED]" } });
  });
  it("injects header on functions requests only", async () => {
    const f = vi.fn().mockResolvedValue({});
    const t = { fetch: f };
    expect(installCorrelationFetch(t)).toBe(true);
    expect(installCorrelationFetch(t)).toBe(false);
    await t.fetch("https://us-central1-p.cloudfunctions.net/foo", {});
    await t.fetch("https://example.com/", {});
    expect(f.mock.calls[0][1].headers.get(CORRELATION_HEADER)).toBe(getTraceId());
    expect(f.mock.calls[1][1].headers).toBeUndefined();
  });
});
