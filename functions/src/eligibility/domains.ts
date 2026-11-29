/**
 * Domain rules for the eligibility gate (todo337). Pure code.
 *
 * Registrable domain is NOT "the last two labels": edu.tw, org.tw, ac.uk, co.uk ... are public
 * suffixes, so last-two would collapse every Taiwanese university into one identity.
 * The suffix list below is the subset of the Public Suffix List (ICANN section) that matters
 * for the allowlists and common registers; unknown hosts fall back to one label left of the
 * final label.
 */

/** Multi-label public suffixes (ICANN section of the PSL). Not exhaustive; extend as needed. */
export const MULTI_LABEL_SUFFIXES: ReadonlySet<string> = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "ltd.uk", "plc.uk", "sch.uk", "nhs.uk", "me.uk", "net.uk",
  "com.au", "edu.au", "org.au", "net.au", "gov.au", "asn.au", "id.au",
  "ac.jp", "co.jp", "or.jp", "go.jp", "ne.jp", "ed.jp", "gr.jp", "ad.jp",
  "ac.kr", "co.kr", "or.kr", "go.kr", "ne.kr", "re.kr", "es.kr", "hs.kr", "ms.kr",
  "edu.tw", "org.tw", "com.tw", "gov.tw", "net.tw", "idv.tw", "club.tw", "game.tw", "ebiz.tw",
  "edu.hk", "org.hk", "com.hk", "gov.hk", "net.hk", "idv.hk",
  "ac.nz", "co.nz", "org.nz", "govt.nz", "school.nz", "net.nz",
  "edu.cn", "com.cn", "org.cn", "gov.cn", "net.cn", "ac.cn",
  "edu.sg", "com.sg", "org.sg", "gov.sg", "net.sg",
  "edu.my", "com.my", "org.my", "gov.my", "net.my",
  "edu.ph", "com.ph", "org.ph", "gov.ph",
  "ac.in", "edu.in", "co.in", "org.in", "gov.in", "net.in", "res.in",
  "ac.il", "co.il", "org.il", "gov.il", "muni.il",
  "ac.za", "co.za", "org.za", "gov.za", "edu.za",
  "edu.br", "com.br", "org.br", "gov.br", "net.br",
  "edu.mx", "com.mx", "org.mx", "gob.mx",
  "edu.co", "com.co", "org.co", "gov.co",
  "edu.ar", "com.ar", "org.ar", "gob.ar",
  "edu.pk", "com.pk", "org.pk", "gov.pk",
  "edu.vn", "com.vn", "org.vn", "gov.vn",
  "ac.th", "co.th", "or.th", "go.th",
  "ac.id", "co.id", "or.id", "go.id", "sch.id",
  "ac.lk", "edu.lk", "edu.eg", "edu.sa", "edu.tr", "k12.tr", "edu.ua", "edu.pl", "edu.pe"
]);

/** Academic suffixes whose registries restrict registration to academic bodies. */
export const ACADEMIC_SUFFIXES: ReadonlySet<string> = new Set([
  "edu", "edu.tw", "ac.uk", "edu.au", "ac.jp", "ac.kr", "edu.hk", "ac.nz",
  "edu.cn", "edu.sg", "edu.my", "ac.in", "edu.in", "ac.il", "ac.za", "edu.br",
  "edu.mx", "edu.co", "edu.ar", "edu.pk", "edu.vn", "ac.th", "ac.id", "edu.ph"
]);

/**
 * Taiwanese regional education sub-suffixes (e.g. kh.edu.tw = Kaohsiung schools). Under
 * edu.tw the PSL registrable domain of kshs.kh.edu.tw is kh.edu.tw, which would merge every
 * school in a county into one identity, so for group identity we keep one more label.
 */
export const TW_REGIONAL_EDU_LABELS: ReadonlySet<string> = new Set([
  "tp", "ntpc", "tyc", "hc", "hcc", "mlc", "tc", "ntct", "chc", "ylc", "cy", "cyc",
  "tn", "kh", "ptc", "tt", "ttct", "hlc", "ilc", "klc", "kl", "pc", "km", "mc", "lc"
]);

/** Providers whose domain says nothing about who the user belongs to. Matched on registrable domain. */
export const PUBLIC_MAIL_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
  "yahoo.com", "yahoo.com.tw", "yahoo.co.jp", "yahoo.co.uk", "yahoo.com.hk", "ymail.com", "rocketmail.com",
  "icloud.com", "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com", "pm.me",
  "gmx.com", "gmx.net", "gmx.de", "mail.com", "zoho.com", "yandex.com", "yandex.ru",
  "qq.com", "163.com", "126.com", "yeah.net", "sina.com", "sina.cn", "sohu.com", "foxmail.com",
  "naver.com", "daum.net", "hanmail.net", "kakao.com",
  "hinet.net", "pchome.com.tw", "seed.net.tw", "so-net.net.tw", "kimo.com",
  "fastmail.com", "tutanota.com", "tuta.io", "hey.com", "duck.com"
]);

/** Lower-cases, strips a trailing dot and rejects anything that is not a plain DNS name. */
export function normalizeHost(host: unknown): string | null {
  if (typeof host !== "string") return null;
  const h = host.trim().toLowerCase().replace(/\.$/, "");
  if (!h || h.length > 253) return null;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h)) return null; // no IDN, no ports, no userinfo
  if (h.split(".").some((l) => !l || l.length > 63 || l.startsWith("-") || l.endsWith("-"))) return null;
  return h;
}

/** Public suffix of a normalised host (longest known multi-label match, else the final label). */
export function publicSuffixOf(host: string): string {
  const labels = host.split(".");
  for (let n = Math.min(labels.length, 3); n >= 2; n--) {
    const cand = labels.slice(-n).join(".");
    if (MULTI_LABEL_SUFFIXES.has(cand)) return cand;
  }
  return labels[labels.length - 1];
}

/** Registrable domain = one label left of the public suffix. Null when the host IS a suffix. */
export function registrableDomain(host: unknown): string | null {
  const h = normalizeHost(host);
  if (!h) return null;
  const suffix = publicSuffixOf(h);
  const labels = h.split(".");
  const suffixLen = suffix.split(".").length;
  if (labels.length <= suffixLen) return null;
  return labels.slice(-(suffixLen + 1)).join(".");
}

/** Domain part of an email address (normalised), or null. */
export function emailDomain(email: unknown): string | null {
  if (typeof email !== "string") return null;
  const at = email.trim().lastIndexOf("@");
  if (at <= 0) return null;
  return normalizeHost(email.trim().slice(at + 1));
}

/**
 * Academic allowlist. Exact match of the registrable domain's public suffix against the
 * allowlist: `x.edu.evil.com` has suffix `com` and fails; `edu.evil.com` is never matched by
 * substring. Bare suffixes (`edu`, `edu.tw`) are not organisations and fail.
 */
export function isAcademicDomain(host: unknown): boolean {
  const h = normalizeHost(host);
  if (!h) return false;
  if (!registrableDomain(h)) return false;
  return ACADEMIC_SUFFIXES.has(publicSuffixOf(h));
}

export function isPublicMailDomain(host: unknown): boolean {
  const reg = registrableDomain(host);
  return reg !== null && PUBLIC_MAIL_DOMAINS.has(reg);
}

/**
 * The identity two members must share to sit in one education group. Registrable domain, except
 * under Taiwan's regional education suffixes where one more label is kept (see
 * TW_REGIONAL_EDU_LABELS). `cs.nccu.edu.tw` and `nccu.edu.tw` share an identity.
 */
export function educationGroupDomain(host: unknown): string | null {
  const h = normalizeHost(host);
  if (!h || !isAcademicDomain(h)) return null;
  const labels = h.split(".");
  if (labels.length >= 4 && labels.slice(-2).join(".") === "edu.tw" && TW_REGIONAL_EDU_LABELS.has(labels[labels.length - 3])) {
    return labels.slice(-4).join(".");
  }
  return registrableDomain(h);
}

/** Identity domain for a non-profit org / member: the ordinary registrable domain. */
export function nonprofitGroupDomain(host: unknown): string | null {
  const reg = registrableDomain(host);
  if (!reg || PUBLIC_MAIL_DOMAINS.has(reg)) return null;
  return reg;
}
