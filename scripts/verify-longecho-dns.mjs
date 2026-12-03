#!/usr/bin/env node

/**
 * Verifies live DNS and HTTP routing for longecho.app and www.longecho.app (todo631):
 * - https://longecho.app -> HTTP 200, no redirect, serves main Longecho SPA
 * - https://www.longecho.app -> HTTP 200, no redirect, serves marketing site
 * - app.longecho.app -> NXDOMAIN / removed from DNS
 * - Optional Cloudflare DNS record check when CLOUDFLARE_LONGECHO_DNS_TOKEN or CLOUDFLARE_API_TOKEN is set
 *
 * Usage:
 *   node scripts/verify-longecho-dns.mjs
 *   node scripts/verify-longecho-dns.mjs --json
 */

import dns from "node:dns/promises";
import { randomUUID } from "node:crypto";
import {
  LONGECHO_DNS_CONTRACT,
  validateCloudflareDnsRecords,
  validateDomainHttpProbe
} from "../src/utils/longechoDnsRouting.js";

const DEFAULT_TIMEOUT_MS = 10000;
const MAX_ATTEMPTS = 3;
const CLOUDFLARE_ZONE_ID = "8d267274f285e6bbb9bdda3bdf624c02";

async function fetchWithTimeoutRetry(url, options = {}) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        ...options,
        signal: controller.signal
      });
      clearTimeout(timer);
      return response;
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
      if (attempt < MAX_ATTEMPTS) {
        const backoffMs = 250 * 2 ** (attempt - 1) + Math.floor(Math.random() * 150);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }
    }
  }
  throw lastError;
}

async function probeHost(host, role, traceId) {
  const url = `https://${host}/`;
  const res = await fetchWithTimeoutRetry(url, {
    method: "GET",
    redirect: "manual",
    headers: {
      "user-agent": "longecho-dns-verifier/1.0",
      "x-correlation-id": traceId
    }
  });
  const body = await res.text();
  const validation = validateDomainHttpProbe({
    host,
    status: res.status,
    location: res.headers.get("location"),
    contentType: res.headers.get("content-type"),
    body,
    role
  });
  return {
    host,
    role,
    url,
    status: res.status,
    location: res.headers.get("location"),
    etag: res.headers.get("etag"),
    ...validation
  };
}

async function checkRetiredHostAbsent(host) {
  try {
    const addresses = await dns.resolveAny(host);
    return {
      host,
      absent: false,
      valid: false,
      errors: [`Retired host ${host} still resolves in DNS: ${JSON.stringify(addresses)}`]
    };
  } catch (err) {
    if (err && (err.code === "ENOTFOUND" || err.code === "ENODATA" || err.code === "NXDOMAIN")) {
      return { host, absent: true, valid: true, errors: [] };
    }
    // Fallback to A/CNAME lookup if resolveAny is refused by upstream resolver
    try {
      const a = await dns.resolve4(host);
      return {
        host,
        absent: false,
        valid: false,
        errors: [`Retired host ${host} still resolves A records: ${a.join(", ")}`]
      };
    } catch (aErr) {
      if (aErr && (aErr.code === "ENOTFOUND" || aErr.code === "ENODATA")) {
        return { host, absent: true, valid: true, errors: [] };
      }
      return {
        host,
        absent: false,
        valid: false,
        errors: [`DNS lookup error for ${host}: ${aErr?.code || aErr?.message || String(aErr)}`]
      };
    }
  }
}

async function checkCloudflareDns(traceId) {
  const token = process.env.CLOUDFLARE_LONGECHO_DNS_TOKEN || process.env.CLOUDFLARE_API_TOKEN;
  if (!token) {
    return { skipped: true, valid: true, errors: [], warnings: ["No Cloudflare API token in environment."] };
  }
  const res = await fetchWithTimeoutRetry(
    `https://api.cloudflare.com/client/v4/zones/${CLOUDFLARE_ZONE_ID}/dns_records?per_page=100`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "x-correlation-id": traceId
      }
    }
  );
  const payload = await res.json();
  if (!res.ok || !payload.success) {
    return {
      skipped: false,
      valid: false,
      errors: [`Cloudflare API error (HTTP ${res.status})`],
      warnings: []
    };
  }
  return {
    skipped: false,
    ...validateCloudflareDnsRecords(payload.result)
  };
}

async function main() {
  const jsonOutput = process.argv.includes("--json");
  const traceId = randomUUID();

  const [apexProbe, marketingProbe, retiredChecks, cloudflare] = await Promise.all([
    probeHost(LONGECHO_DNS_CONTRACT.apex.host, "app", traceId),
    probeHost(LONGECHO_DNS_CONTRACT.marketing.host, "marketing", traceId),
    Promise.all(LONGECHO_DNS_CONTRACT.retiredHosts.map((h) => checkRetiredHostAbsent(h))),
    checkCloudflareDns(traceId)
  ]);

  const allValid =
    apexProbe.valid &&
    marketingProbe.valid &&
    retiredChecks.every((c) => c.valid) &&
    cloudflare.valid;

  const report = {
    schemaVersion: LONGECHO_DNS_CONTRACT.schemaVersion,
    timestamp: new Date().toISOString(),
    traceId,
    valid: allValid,
    checks: {
      apex: apexProbe,
      marketing: marketingProbe,
      retired: retiredChecks,
      cloudflare
    }
  };

  if (jsonOutput) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`Longecho DNS & HTTP Verification (traceId=${traceId})\n`);
    process.stdout.write(`- ${apexProbe.host} (app): HTTP ${apexProbe.status} ${apexProbe.valid ? "PASS" : "FAIL"}\n`);
    for (const err of apexProbe.errors) process.stdout.write(`    ERROR: ${err}\n`);
    process.stdout.write(`- ${marketingProbe.host} (marketing): HTTP ${marketingProbe.status} ${marketingProbe.valid ? "PASS" : "FAIL"}\n`);
    for (const err of marketingProbe.errors) process.stdout.write(`    ERROR: ${err}\n`);
    for (const r of retiredChecks) {
      process.stdout.write(`- ${r.host} (retired): ${r.valid ? "PASS (absent)" : "FAIL"}\n`);
      for (const err of r.errors) process.stdout.write(`    ERROR: ${err}\n`);
    }
    if (!cloudflare.skipped) {
      process.stdout.write(`- Cloudflare DNS records: ${cloudflare.valid ? "PASS" : "FAIL"}\n`);
      for (const err of cloudflare.errors) process.stdout.write(`    ERROR: ${err}\n`);
    }
  }

  process.exit(allValid ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write(`${JSON.stringify({ level: "error", message: err?.message || String(err) })}\n`);
  process.exit(1);
});
