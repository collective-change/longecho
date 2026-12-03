# Longecho DNS & Firebase Hosting Routing (todo631)

This document defines the canonical DNS and Firebase Hosting domain bindings for `longecho.app`.

## Canonical Domain Topology

| Hostname | Role | Cloudflare DNS Record | Firebase Project / Site | HTTP Behavior |
| :--- | :--- | :--- | :--- | :--- |
| `longecho.app` | Main Longecho web application (SPA/PWA) | `A` -> `199.36.158.100` (DNS-only) + `TXT` `hosting-site=mipa-2` | `mipa-2` / `mipa-2` | HTTP `200` (no HTTP redirect); SPA routes `/` -> `/auth` or `/orgs` via `src/router/product-host.js` |
| `www.longecho.app` | Longecho marketing site | `CNAME` -> `longecho-marketing.web.app` (DNS-only) | `mipa-2` / `longecho-marketing` | HTTP `200` directly (**never** redirects to apex `longecho.app`) |
| `app.longecho.app` | **Retired** (removed) | None (NXDOMAIN) | Removed from `longecho-prod` | Does not resolve; eliminates Firebase `auth/network-request-failed` from stale/unauthorized `longecho-prod` binding |
| `collective-change.org` | Collective Change org site & alternate app entry | Managed in `collective-change.org` zone | `mipa-2` / `mipa-2` | HTTP `200` |

## Invariants

1. **No inverted routing**: `longecho.app` TXT record must be `hosting-site=mipa-2`, never `hosting-site=longecho-marketing`.
2. **No redirects on `www.longecho.app`**: Both Cloudflare (DNS-only, no Page Rules/Redirect Rules) and Firebase Hosting (`customDomains/www.longecho.app` has no `redirectTarget`) must serve HTTP `200` directly on `https://www.longecho.app`.
3. **DNS-only (gray cloud)**: Both `longecho.app` (`A`) and `www.longecho.app` (`CNAME`) remain unproxied (`proxied: false`) so Firebase Hosting terminates TLS cleanly using the `PROJECT_GROUPED` certificate on `mipa-2`.
4. **Retired `app.longecho.app`**: Neither `CNAME app.longecho.app` nor `TXT _acme-challenge.app.longecho.app` may exist in Cloudflare DNS.
5. **Firebase Auth**: `longecho.app` is registered in `mipa-2` Firebase Auth `authorizedDomains`, ensuring sign-in and password flows work cleanly on apex.

## Verification

Run the automated verifier (checks live HTTP 200 without redirects, SPA vs. marketing content markers, `app.longecho.app` NXDOMAIN, and Cloudflare DNS records when a token is present):

```bash
node scripts/verify-longecho-dns.mjs
```

Manual `curl` check (without `-L` so any redirect is immediately visible):

```bash
curl -sSI https://longecho.app
curl -sSI https://www.longecho.app
```
