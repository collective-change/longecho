// longecho.app is the product; collective-change.org is the organisation's own site.
// Both are served by this one bundle, so the front page depends on the host.
// The marketing copy for longecho lives on www.longecho.app (longecho-marketing),
// a separate site that never reaches this app.
export const PRODUCT_HOSTS = ["longecho.app"];

export function isProductHost(hostname) {
  return typeof hostname === "string" && PRODUCT_HOSTS.includes(hostname.toLowerCase());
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
