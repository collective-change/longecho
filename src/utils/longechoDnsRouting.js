// Declarative DNS & HTTP routing contract and validators for longecho.app (todo631).
// Ensures longecho.app serves the main Firebase app (mipa-2 / 199.36.158.100),
// www.longecho.app serves the marketing site (longecho-marketing.web.app) with
// HTTP 200 and NO redirect to apex, and retired host app.longecho.app is absent.

import { PRODUCT_HOSTS, MARKETING_HOSTS, RETIRED_HOSTS } from "../router/product-host.js";

export const LONGECHO_DNS_SCHEMA_VERSION = 1;

export const LONGECHO_DNS_CONTRACT = Object.freeze({
  schemaVersion: LONGECHO_DNS_SCHEMA_VERSION,
  zone: "longecho.app",
  firebaseHostingIp: "199.36.158.100",
  apex: Object.freeze({
    host: PRODUCT_HOSTS[0],
    role: "app",
    recordType: "A",
    expectedTarget: "199.36.158.100",
    hostingSiteTxt: "hosting-site=mipa-2",
    proxied: false,
    expectedStatus: 200,
    allowRedirect: false
  }),
  marketing: Object.freeze({
    host: MARKETING_HOSTS[0],
    role: "marketing",
    recordType: "CNAME",
    expectedTarget: "longecho-marketing.web.app",
    proxied: false,
    expectedStatus: 200,
    allowRedirect: false
  }),
  retiredHosts: Object.freeze([...RETIRED_HOSTS])
});

function normalizeHost(name) {
  return String(name || "").trim().toLowerCase().replace(/\.$/, "");
}

function normalizeTxt(content) {
  return String(content || "").trim().replace(/^"|"$/g, "");
}

function isSpaAppHtml(html) {
  return /id=["']?q-app["']?/i.test(html) || html.includes("<!-- quasar:entry-point -->");
}

/**
 * Validates a list of Cloudflare DNS records for the longecho.app zone against
 * LONGECHO_DNS_CONTRACT. Pure and side-effect free.
 *
 * @param {Array<{type: string, name: string, content: string, proxied?: boolean}>} records
 * @returns {{ schemaVersion: number, valid: boolean, errors: string[], warnings: string[] }}
 */
export function validateCloudflareDnsRecords(records) {
  const errors = [];
  const warnings = [];

  if (!Array.isArray(records)) {
    return {
      schemaVersion: LONGECHO_DNS_SCHEMA_VERSION,
      valid: false,
      errors: ["DNS records payload must be an array."],
      warnings
    };
  }

  const normalized = records.map((r) => ({
    type: String(r?.type || "").toUpperCase(),
    name: normalizeHost(r?.name),
    content: normalizeTxt(r?.content),
    proxied: Boolean(r?.proxied)
  }));

  // 1. Apex A record -> Firebase Hosting IP 199.36.158.100 (DNS-only)
  const apexARecords = normalized.filter(
    (r) => r.type === "A" && r.name === LONGECHO_DNS_CONTRACT.apex.host
  );
  const matchingApexA = apexARecords.find(
    (r) => r.content === LONGECHO_DNS_CONTRACT.apex.expectedTarget
  );
  if (!matchingApexA) {
    errors.push(
      `Missing A record for ${LONGECHO_DNS_CONTRACT.apex.host} -> ${LONGECHO_DNS_CONTRACT.apex.expectedTarget}.`
    );
  } else if (matchingApexA.proxied) {
    errors.push(
      `A record for ${LONGECHO_DNS_CONTRACT.apex.host} must be DNS-only (proxied=false) for Firebase Hosting TLS.`
    );
  }
  for (const extraA of apexARecords) {
    if (extraA.content !== LONGECHO_DNS_CONTRACT.apex.expectedTarget) {
      errors.push(
        `Unexpected A record for ${LONGECHO_DNS_CONTRACT.apex.host}: ${extraA.content} (expected ${LONGECHO_DNS_CONTRACT.apex.expectedTarget}).`
      );
    }
  }

  // 2. Apex TXT hosting-site=mipa-2 (must not point at longecho-marketing)
  const apexTxtRecords = normalized.filter(
    (r) => r.type === "TXT" && r.name === LONGECHO_DNS_CONTRACT.apex.host
  );
  const hostingSiteRecords = apexTxtRecords.filter((r) =>
    r.content.toLowerCase().startsWith("hosting-site=")
  );
  const hasAppSiteTxt = hostingSiteRecords.some(
    (r) => r.content === LONGECHO_DNS_CONTRACT.apex.hostingSiteTxt
  );
  if (!hasAppSiteTxt) {
    errors.push(
      `Missing TXT record for ${LONGECHO_DNS_CONTRACT.apex.host} -> ${LONGECHO_DNS_CONTRACT.apex.hostingSiteTxt}.`
    );
  }
  for (const siteTxt of hostingSiteRecords) {
    if (siteTxt.content !== LONGECHO_DNS_CONTRACT.apex.hostingSiteTxt) {
      errors.push(
        `Inverted or conflicting hosting-site TXT on ${LONGECHO_DNS_CONTRACT.apex.host}: "${siteTxt.content}".`
      );
    }
  }

  // 3. www.longecho.app CNAME -> longecho-marketing.web.app (DNS-only, no apex redirect)
  const wwwRecords = normalized.filter(
    (r) => r.name === LONGECHO_DNS_CONTRACT.marketing.host && (r.type === "CNAME" || r.type === "A" || r.type === "AAAA")
  );
  const wwwCname = wwwRecords.find((r) => r.type === "CNAME");
  if (!wwwCname || normalizeHost(wwwCname.content) !== LONGECHO_DNS_CONTRACT.marketing.expectedTarget) {
    errors.push(
      `Expected CNAME ${LONGECHO_DNS_CONTRACT.marketing.host} -> ${LONGECHO_DNS_CONTRACT.marketing.expectedTarget}.`
    );
  } else if (wwwCname.proxied) {
    errors.push(
      `CNAME for ${LONGECHO_DNS_CONTRACT.marketing.host} must be DNS-only (proxied=false) to avoid Cloudflare redirect/TLS interference.`
    );
  }
  if (wwwRecords.some((r) => r.type === "A" || r.type === "AAAA")) {
    errors.push(
      `${LONGECHO_DNS_CONTRACT.marketing.host} must use CNAME to ${LONGECHO_DNS_CONTRACT.marketing.expectedTarget}, not A/AAAA.`
    );
  }

  // 4. Retired hosts (app.longecho.app and its ACME challenge) must be completely absent
  for (const retired of LONGECHO_DNS_CONTRACT.retiredHosts) {
    const retiredMatches = normalized.filter(
      (r) => r.name === retired || r.name.endsWith(`.${retired}`)
    );
    for (const m of retiredMatches) {
      errors.push(
        `Retired host record still present: ${m.type} ${m.name} -> ${m.content} (must be removed).`
      );
    }
  }

  return {
    schemaVersion: LONGECHO_DNS_SCHEMA_VERSION,
    valid: errors.length === 0,
    errors,
    warnings
  };
}

/**
 * Validates a direct (non-following) HTTP probe against a longecho.app host.
 * Rejects any 3xx redirect (including www -> apex) and checks role-appropriate HTML.
 *
 * @param {{ host: string, status: number, location?: string|null, contentType?: string|null, body?: string, role: "app"|"marketing" }} probe
 * @returns {{ schemaVersion: number, valid: boolean, errors: string[] }}
 */
export function validateDomainHttpProbe(probe) {
  const errors = [];
  const host = normalizeHost(probe?.host);
  const status = Number(probe?.status);
  const location = probe?.location || null;
  const contentType = String(probe?.contentType || "");
  const body = String(probe?.body || "");
  const role = probe?.role;

  if (status >= 300 && status < 400) {
    errors.push(
      `${host} returned HTTP ${status} redirect${location ? ` -> ${location}` : ""}; redirects are forbidden.`
    );
  } else if (status !== 200) {
    errors.push(`${host} returned HTTP ${status}; expected HTTP 200.`);
  }

  if (location) {
    if (!(status >= 300 && status < 400)) {
      errors.push(`${host} included unexpected Location header: ${location}.`);
    }
  }

  if (contentType && !contentType.toLowerCase().includes("text/html")) {
    errors.push(`${host} returned non-HTML content-type "${contentType}".`);
  }

  if (body.includes("Firebase Hosting Setup Complete")) {
    errors.push(`${host} served Firebase Hosting placeholder page.`);
  }

  if (role === "app") {
    if (!isSpaAppHtml(body)) {
      errors.push(`${host} (app) is missing the SPA mount root (<div id="q-app">); routing may be inverted.`);
    }
  } else if (role === "marketing") {
    if (isSpaAppHtml(body)) {
      errors.push(`${host} (marketing) served the SPA shell (<div id="q-app">); routing is inverted.`);
    }
    if (!/<title[^>]*>[\s\S]*longecho[\s\S]*<\/title>/i.test(body)) {
      errors.push(`${host} (marketing) is missing a Longecho <title>.`);
    }
  } else {
    errors.push(`Unknown probe role "${String(role)}"; expected "app" or "marketing".`);
  }

  return {
    schemaVersion: LONGECHO_DNS_SCHEMA_VERSION,
    valid: errors.length === 0,
    errors
  };
}
