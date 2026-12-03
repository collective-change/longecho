import { describe, it, expect } from "vitest";
import {
  LONGECHO_DNS_CONTRACT,
  LONGECHO_DNS_SCHEMA_VERSION,
  validateCloudflareDnsRecords,
  validateDomainHttpProbe
} from "@/utils/longechoDnsRouting";

const CANONICAL_RECORDS = [
  { type: "A", name: "longecho.app", content: "199.36.158.100", proxied: false },
  { type: "TXT", name: "longecho.app", content: "hosting-site=mipa-2", proxied: false },
  { type: "CNAME", name: "www.longecho.app", content: "longecho-marketing.web.app", proxied: false },
  { type: "TXT", name: "_dmarc.longecho.app", content: "v=DMARC1; p=none;", proxied: false },
  { type: "CNAME", name: "send.longecho.app", content: "send.forge.rmta.net", proxied: false }
];

const APP_SPA_HTML =
  '<!DOCTYPE html><html><head><title>Longecho</title></head><body><div id="q-app"></div></body></html>';

const MARKETING_HTML =
  '<!DOCTYPE html><html><head><title>Longecho - Model what a decision sets off</title></head><body><main>Marketing</main></body></html>';

describe("Longecho DNS & HTTP routing contract (todo631)", () => {
  it("declares the canonical apex->app, www->marketing, retired app.longecho.app contract", () => {
    expect(LONGECHO_DNS_CONTRACT.schemaVersion).toBe(LONGECHO_DNS_SCHEMA_VERSION);
    expect(LONGECHO_DNS_CONTRACT.apex.host).toBe("longecho.app");
    expect(LONGECHO_DNS_CONTRACT.apex.expectedTarget).toBe("199.36.158.100");
    expect(LONGECHO_DNS_CONTRACT.apex.hostingSiteTxt).toBe("hosting-site=mipa-2");
    expect(LONGECHO_DNS_CONTRACT.apex.allowRedirect).toBe(false);
    expect(LONGECHO_DNS_CONTRACT.marketing.host).toBe("www.longecho.app");
    expect(LONGECHO_DNS_CONTRACT.marketing.expectedTarget).toBe("longecho-marketing.web.app");
    expect(LONGECHO_DNS_CONTRACT.marketing.allowRedirect).toBe(false);
    expect(LONGECHO_DNS_CONTRACT.retiredHosts).toContain("app.longecho.app");
  });

  describe("validateCloudflareDnsRecords", () => {
    it("accepts the canonical Cloudflare DNS record set", () => {
      const result = validateCloudflareDnsRecords(CANONICAL_RECORDS);
      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
      expect(result.schemaVersion).toBe(LONGECHO_DNS_SCHEMA_VERSION);
    });

    it("rejects inverted apex TXT hosting-site=longecho-marketing", () => {
      const inverted = CANONICAL_RECORDS.map((r) =>
        r.type === "TXT" && r.name === "longecho.app"
          ? { ...r, content: "hosting-site=longecho-marketing" }
          : r
      );
      const result = validateCloudflareDnsRecords(inverted);
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("hosting-site=mipa-2"))).toBe(true);
      expect(result.errors.some((e) => e.includes("hosting-site=longecho-marketing"))).toBe(true);
    });

    it("rejects leftover app.longecho.app CNAME or ACME TXT records", () => {
      const withRetired = [
        ...CANONICAL_RECORDS,
        { type: "CNAME", name: "app.longecho.app", content: "longecho-prod.web.app", proxied: false },
        { type: "TXT", name: "_acme-challenge.app.longecho.app", content: "token", proxied: false }
      ];
      const result = validateCloudflareDnsRecords(withRetired);
      expect(result.valid).toBe(false);
      expect(result.errors.filter((e) => e.includes("Retired host")).length).toBe(2);
    });

    it("rejects proxied (orange-cloud) apex A or www CNAME records", () => {
      const proxied = CANONICAL_RECORDS.map((r) =>
        r.name === "longecho.app" && r.type === "A"
          ? { ...r, proxied: true }
          : r.name === "www.longecho.app"
            ? { ...r, proxied: true }
            : r
      );
      const result = validateCloudflareDnsRecords(proxied);
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("longecho.app") && e.includes("proxied=false"))).toBe(true);
      expect(result.errors.some((e) => e.includes("www.longecho.app") && e.includes("proxied=false"))).toBe(true);
    });

    it("rejects wrong apex IP or missing www marketing CNAME", () => {
      const broken = [
        { type: "A", name: "longecho.app", content: "1.2.3.4", proxied: false },
        { type: "TXT", name: "longecho.app", content: "hosting-site=mipa-2", proxied: false },
        { type: "CNAME", name: "www.longecho.app", content: "longecho.app", proxied: false }
      ];
      const result = validateCloudflareDnsRecords(broken);
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("199.36.158.100"))).toBe(true);
      expect(result.errors.some((e) => e.includes("longecho-marketing.web.app"))).toBe(true);
    });

    it("rejects non-array input cleanly", () => {
      const result = validateCloudflareDnsRecords(null);
      expect(result.valid).toBe(false);
      expect(result.errors[0]).toContain("array");
    });
  });

  describe("validateDomainHttpProbe", () => {
    it("passes HTTP 200 without redirect for longecho.app serving the SPA", () => {
      const result = validateDomainHttpProbe({
        host: "longecho.app",
        status: 200,
        location: null,
        contentType: "text/html; charset=utf-8",
        body: APP_SPA_HTML,
        role: "app"
      });
      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
    });

    it("passes HTTP 200 without redirect for www.longecho.app serving marketing HTML", () => {
      const result = validateDomainHttpProbe({
        host: "www.longecho.app",
        status: 200,
        location: null,
        contentType: "text/html; charset=utf-8",
        body: MARKETING_HTML,
        role: "marketing"
      });
      expect(result.valid).toBe(true);
      expect(result.errors).toEqual([]);
    });

    it("rejects ANY 3xx redirect on www.longecho.app (e.g. redirect to apex)", () => {
      for (const code of [301, 302, 307, 308]) {
        const result = validateDomainHttpProbe({
          host: "www.longecho.app",
          status: code,
          location: "https://longecho.app/",
          contentType: "text/html",
          body: MARKETING_HTML,
          role: "marketing"
        });
        expect(result.valid).toBe(false);
        expect(result.errors.some((e) => e.includes(`HTTP ${code}`) && e.includes("redirects are forbidden"))).toBe(true);
      }
    });

    it("rejects inverted HTML payloads (marketing served on apex, or SPA served on www)", () => {
      const apexInverted = validateDomainHttpProbe({
        host: "longecho.app",
        status: 200,
        location: null,
        contentType: "text/html",
        body: MARKETING_HTML,
        role: "app"
      });
      expect(apexInverted.valid).toBe(false);
      expect(apexInverted.errors.some((e) => e.includes("inverted"))).toBe(true);

      const wwwInverted = validateDomainHttpProbe({
        host: "www.longecho.app",
        status: 200,
        location: null,
        contentType: "text/html",
        body: APP_SPA_HTML,
        role: "marketing"
      });
      expect(wwwInverted.valid).toBe(false);
      expect(wwwInverted.errors.some((e) => e.includes("inverted"))).toBe(true);
    });

    it("rejects 404 or Firebase placeholder pages", () => {
      const notFound = validateDomainHttpProbe({
        host: "longecho.app",
        status: 404,
        contentType: "text/html",
        body: "<html><title>Site Not Found</title></html>",
        role: "app"
      });
      expect(notFound.valid).toBe(false);
      expect(notFound.errors.some((e) => e.includes("HTTP 404"))).toBe(true);

      const placeholder = validateDomainHttpProbe({
        host: "longecho.app",
        status: 200,
        contentType: "text/html",
        body: "<html><title>Welcome</title><body>Firebase Hosting Setup Complete</body></html>",
        role: "app"
      });
      expect(placeholder.valid).toBe(false);
      expect(placeholder.errors.some((e) => e.includes("placeholder"))).toBe(true);
    });
  });
});
