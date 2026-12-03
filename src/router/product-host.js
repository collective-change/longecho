// longecho.app is the product; collective-change.org is the organisation's own site.
// Both are served by this one bundle (Firebase Hosting site mipa-2, 199.36.158.100),
// so the front page depends on the host.
// The marketing copy for longecho lives on www.longecho.app (longecho-marketing),
// a separate site that serves HTTP 200 directly and never redirects to apex.
// app.longecho.app is retired and must not resolve (todo631).
export const PRODUCT_HOSTS = ["longecho.app"];
export const MARKETING_HOSTS = ["www.longecho.app"];
export const RETIRED_HOSTS = ["app.longecho.app"];

export function isProductHost(hostname) {
  return typeof hostname === "string" && PRODUCT_HOSTS.includes(hostname.toLowerCase());
}

export function isMarketingHost(hostname) {
  return typeof hostname === "string" && MARKETING_HOSTS.includes(hostname.toLowerCase());
}

export function isRetiredHost(hostname) {
  return typeof hostname === "string" && RETIRED_HOSTS.includes(hostname.toLowerCase());
}

/**
 * Where a visit to a front-page path (/ or /about) should go on the product host:
 * signed-in users to their models, everyone else to sign-in/register.
 * Returns null when no redirect applies (other host or other path).
 */
export function productHostRedirect(hostname, path, loggedIn) {
  if (!isProductHost(hostname)) return null;
  if (path !== "/" && path !== "/about") return null;
  return loggedIn ? "/orgs" : "/auth";
}
