/**
 * Register access for the eligibility gate (todo337).
 *
 * Every lookup answers one of three things, and ONLY `not_found` from an available register may
 * lead to a rejection:
 *   found        - the identifier is in the register
 *   not_found    - the register was reachable, its contract held, and the identifier is absent
 *   unavailable  - unreachable, wrong payload, or the contract drifted: grant + flag, record why
 *
 * Matching is always by identifier (EIN / 統編). Names are returned as evidence only and are
 * never compared.
 *
 * The two JS/XHR TW registers (grouptw, sasw) cannot be read from raw HTML. We pin the part of
 * the contract that IS visible (form field set, form action, canaries) and throw
 * RegisterContractError when it changes, so a silently rewritten page can never turn into
 * "nobody qualifies".
 */

export type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<unknown>;
}>;

export type RegisterLookup =
  | { status: "found"; registerId: string; record: RegisterRecord }
  | { status: "not_found"; registerId: string }
  | { status: "unavailable"; registerId: string; reason: string };

export interface RegisterRecord {
  identifier: string;
  /** Evidence only; never compared. */
  name?: string;
  /** US: IRS SUBSECTION, e.g. "03". */
  subsection?: string;
  /** US: IRS STATUS code when known. */
  statusCode?: string;
}

export class RegisterContractError extends Error {
  constructor(public readonly registerId: string, message: string) {
    super(`[register contract: ${registerId}] ${message}`);
    this.name = "RegisterContractError";
  }
}

// ---------- pinned contracts ----------

export interface HtmlContract {
  registerId: string;
  url: string;
  /** Regex source with one capture group naming a form field. */
  fieldPattern?: string;
  /** Every one of these must be present; extra fields are tolerated, missing ones are fatal. */
  expectedFields: readonly string[];
  /** Exact form action expected to appear in the HTML. */
  formAction?: string;
  canaries: readonly string[];
  minBytes: number;
}

/** Measured 2026-11-27/28. See longecho-eligibility/registers.json. */
export const GROUPTW_CONTRACT: HtmlContract = {
  registerId: "tw-national-associations-search",
  url: "https://grouptw.moi.gov.tw/searchGroup",
  fieldPattern: "name=\"(Q_[A-Za-z]+|IsQuery|page|size|tab)\"",
  expectedFields: ["Q_AccountName", "Q_ID", "Q_Name", "Q_Type", "Q_Status", "Q_Address"],
  canaries: ["SearchGroup", "人民團體法", "立案"],
  minBytes: 10000
};

export const SASW_CONTRACT: HtmlContract = {
  registerId: "tw-mohw-fundraising",
  url: "https://sasw.mohw.gov.tw/app39/fundactivity/fundactivityIndex?offset=0&max=5",
  formAction: "/app39/fundactivity/index",
  expectedFields: [],
  canaries: ["fundactivity", "公益勸募", "勸募活動"],
  minBytes: 5000
};

export const TW_XHR_CONTRACTS: readonly HtmlContract[] = [GROUPTW_CONTRACT, SASW_CONTRACT];

export function extractFormFields(html: string, fieldPattern: string): string[] {
  const re = new RegExp(fieldPattern, "g");
  const found = new Set<string>();
  for (const m of html.matchAll(re)) {
    if (m[1]) found.add(m[1]);
  }
  return [...found];
}

/** Throws RegisterContractError on any drift. Returns the observed field set. */
export function assertHtmlContract(contract: HtmlContract, html: string): string[] {
  if (Buffer.byteLength(html) < contract.minBytes) {
    throw new RegisterContractError(contract.registerId, `payload is ${Buffer.byteLength(html)} bytes, expected at least ${contract.minBytes}`);
  }
  const missingCanaries = contract.canaries.filter((c) => !html.includes(c));
  if (missingCanaries.length) {
    throw new RegisterContractError(contract.registerId, `canaries missing: ${missingCanaries.join(", ")}`);
  }
  if (contract.formAction && !html.includes(contract.formAction)) {
    throw new RegisterContractError(contract.registerId, `form action ${contract.formAction} no longer present`);
  }
  const observed = contract.fieldPattern ? extractFormFields(html, contract.fieldPattern) : [];
  const missing = contract.expectedFields.filter((f) => !observed.includes(f));
  if (missing.length) {
    throw new RegisterContractError(contract.registerId, `field set changed; missing: ${missing.join(", ")} (observed: ${observed.join(", ") || "none"})`);
  }
  return observed;
}

/** Fetches the page and checks the pinned contract. Throws RegisterContractError on drift. */
export async function checkHtmlRegisterContract(contract: HtmlContract, fetchFn: FetchLike): Promise<string[]> {
  const res = await fetchFn(contract.url);
  if (!res.ok) throw new RegisterContractError(contract.registerId, `HTTP ${res.status}`);
  return assertHtmlContract(contract, await res.text());
}

// ---------- US: IRS EO BMF via ProPublica (same IRS data, JSON) ----------

export const IRS_BMF_EXPECTED_FIELDS = ["EIN", "NAME", "SUBSECTION", "STATUS", "RULING", "DEDUCTIBILITY", "NTEE_CD"] as const;
const PROPUBLICA_ORG = "https://projects.propublica.org/nonprofits/api/v2/organizations";

export const US_REGISTER_ID = "us-irs-eo-bmf";

/**
 * Looks an EIN up in the IRS EO BMF (through ProPublica's JSON view of it). 404 is the register
 * saying "no such EIN"; anything else unexpected is `unavailable`.
 */
export async function lookupUsEin(ein: string, fetchFn: FetchLike): Promise<RegisterLookup> {
  let res;
  try {
    res = await fetchFn(`${PROPUBLICA_ORG}/${ein}.json`);
  } catch (e) {
    return { status: "unavailable", registerId: US_REGISTER_ID, reason: `fetch failed: ${(e as Error).message}` };
  }
  if (res.status === 404) return { status: "not_found", registerId: US_REGISTER_ID };
  if (!res.ok) return { status: "unavailable", registerId: US_REGISTER_ID, reason: `HTTP ${res.status}` };
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { status: "unavailable", registerId: US_REGISTER_ID, reason: "response was not JSON" };
  }
  const org = (body as { organization?: Record<string, unknown> })?.organization;
  if (!org || typeof org !== "object" || !("subsection_code" in org) || !("ein" in org)) {
    // The field the decision depends on is gone: the contract drifted, which is NOT a miss.
    return { status: "unavailable", registerId: US_REGISTER_ID, reason: "contract drift: organization.ein/subsection_code missing" };
  }
  if (String(org.ein).replace(/\D/g, "") !== ein) {
    return { status: "unavailable", registerId: US_REGISTER_ID, reason: "returned EIN does not match the one asked for" };
  }
  return {
    status: "found",
    registerId: US_REGISTER_ID,
    record: {
      identifier: ein,
      name: typeof org.name === "string" ? org.name : undefined,
      subsection: String(org.subsection_code).padStart(2, "0")
    }
  };
}

// ---------- TW: 財政部 非營利事業機關團體資料集 (daily CSV, pure lookup by 統編) ----------

export const TW_MOF_REGISTER_ID = "tw-mof-nonprofit-opendata-csv";
export const TW_MOF_CSV_URL = "https://eip.fia.gov.tw/data/BGMOPEN99.csv";
export const TW_MOF_EXPECTED_FIELDS = ["統一編號", "單位名稱", "機關所在縣市", "最近異動日期", "最近異動原因", "原因說明文字"] as const;

/** Minimal CSV line splitter (handles quoted fields and doubled quotes). */
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === "\"" && line[i + 1] === "\"") { cur += "\""; i++; }
      else if (ch === "\"") q = false;
      else cur += ch;
    } else if (ch === "\"") q = true;
    else if (ch === ",") { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

export interface TwNonprofitIndex {
  /** 統編 -> 單位名稱 (evidence only). */
  byBan: Map<string, string>;
}

/** Parses the MOF CSV. Throws RegisterContractError if the header lost any pinned field. */
export function parseTwNonprofitCsv(csv: string): TwNonprofitIndex {
  const text = csv.replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/);
  const header = splitCsvLine(lines[0] ?? "").map((h) => h.trim());
  const missing = TW_MOF_EXPECTED_FIELDS.filter((f) => !header.includes(f));
  if (missing.length) {
    throw new RegisterContractError(TW_MOF_REGISTER_ID, `field set changed; missing: ${missing.join(", ")} (observed: ${header.join(", ")})`);
  }
  const iBan = header.indexOf("統一編號");
  const iName = header.indexOf("單位名稱");
  const byBan = new Map<string, string>();
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const cols = splitCsvLine(lines[i]);
    const ban = (cols[iBan] ?? "").trim();
    if (/^\d{8}$/.test(ban)) byBan.set(ban, (cols[iName] ?? "").trim());
  }
  if (byBan.size < 1000) {
    // A near-empty parse is a broken parser/page, not a register with no organisations.
    throw new RegisterContractError(TW_MOF_REGISTER_ID, `only ${byBan.size} rows parsed; expected on the order of 100,000`);
  }
  return { byBan };
}

export function lookupTwBan(ban: string, index: TwNonprofitIndex): RegisterLookup {
  const name = index.byBan.get(ban);
  if (name === undefined) return { status: "not_found", registerId: TW_MOF_REGISTER_ID };
  return { status: "found", registerId: TW_MOF_REGISTER_ID, record: { identifier: ban, name } };
}

/** Loads and parses the MOF CSV; failures become `unavailable`, never an exception. */
export async function loadTwNonprofitIndex(
  fetchFn: FetchLike
): Promise<{ index: TwNonprofitIndex } | { unavailable: string }> {
  try {
    const res = await fetchFn(TW_MOF_CSV_URL);
    if (!res.ok) return { unavailable: `HTTP ${res.status}` };
    return { index: parseTwNonprofitCsv(await res.text()) };
  } catch (e) {
    return { unavailable: (e as Error).message };
  }
}
