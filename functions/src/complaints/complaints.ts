/**
 * Complaints and corrections (MIPA-63)
 *
 * A no-login intake. The browser never touches the `complaints` collection
 * (firestore.rules deny every client read and write): complaints are sensitive
 * personal data and the write path has to be rate limited, which only a server can do.
 *
 *  - submitComplaint:      validate, rate limit per IP per hour, store, return a receipt
 *  - getComplaintReceipt:  the complainant's own copy, proven by the receipt secret
 *  - getPublicComplaints:  the public register: only fields the complainant agreed to publish
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { onCall, HttpsError, CallableRequest } from "firebase-functions/v2/https";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import { withCorrelation } from "../utils/logger";
import { RATE_LIMIT_POLICIES, withRateLimit } from "../middleware/rateLimit";

export const COMPLAINTS_COLLECTION = "complaints";
export const COMPLAINT_RATE_COLLECTION = "complaintRateLimits";
/** Complaints accepted per IP address per hour. */
export const MAX_COMPLAINTS_PER_IP_PER_HOUR = 5;
export const COMPLAINT_LANGUAGES = ["en-us", "zh-tw", "other"] as const;

export const FIELD_LIMITS = {
  who: 200,
  contact: 200,
  record: 500,
  wrong: 5000,
  harm: 3000,
  remedy: 3000
} as const;

export interface ComplaintInput {
  who: string;
  contact: string;
  record: string;
  wrong: string;
  harm: string;
  remedy: string;
  language: (typeof COMPLAINT_LANGUAGES)[number];
  publishConsent: boolean;
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** Validates and normalises submitted data. Throws HttpsError("invalid-argument"). */
export function validateComplaint(data: unknown): ComplaintInput {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  // Honeypot: real people never fill the hidden field.
  if (str(d.website)) {
    throw new HttpsError("invalid-argument", "Could not accept this submission.");
  }
  const out = {
    who: str(d.who),
    contact: str(d.contact),
    record: str(d.record),
    wrong: str(d.wrong),
    harm: str(d.harm),
    remedy: str(d.remedy)
  };
  for (const key of ["who", "contact", "record", "wrong"] as const) {
    if (!out[key]) {
      throw new HttpsError("invalid-argument", `Missing required field: ${key}.`);
    }
  }
  for (const key of Object.keys(FIELD_LIMITS) as (keyof typeof FIELD_LIMITS)[]) {
    if (out[key].length > FIELD_LIMITS[key]) {
      throw new HttpsError("invalid-argument", `Field too long: ${key}.`);
    }
  }
  const language = str(d.language) || "en-us";
  if (!(COMPLAINT_LANGUAGES as readonly string[]).includes(language)) {
    throw new HttpsError("invalid-argument", "Unsupported language.");
  }
  return {
    ...out,
    language: language as ComplaintInput["language"],
    publishConsent: d.publishConsent === true
  };
}

export function makeReference(now: Date = new Date()): string {
  const day = now.toISOString().slice(0, 10).replace(/-/g, "");
  const suffix = randomBytes(4).toString("hex").toUpperCase();
  return `CMP-${day}-${suffix}`;
}

export function isValidReference(ref: unknown): ref is string {
  return typeof ref === "string" && /^CMP-\d{8}-[0-9A-F]{8}$/.test(ref);
}

export function makeReceiptSecret(): string {
  return randomBytes(24).toString("hex");
}

export function secretMatches(secret: unknown, storedHash: unknown): boolean {
  if (typeof secret !== "string" || typeof storedHash !== "string") return false;
  const a = Buffer.from(sha256(secret), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Rate-limit bucket id: hashed IP (never stored raw) plus the hour. */
export function rateBucketId(ip: string, now: Date = new Date()): string {
  const hour = now.toISOString().slice(0, 13);
  return `${sha256(`complaint-ip:${ip}`).slice(0, 32)}_${hour}`;
}

export function clientIp(request: CallableRequest): string {
  const raw = request.rawRequest;
  const fwd = raw?.headers?.["x-forwarded-for"];
  const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim();
  return first || raw?.ip || "unknown";
}

/** The fields the public register may show. Everything else stays private. */
export function toPublicRow(id: string, doc: Record<string, unknown>) {
  const created = doc.createdAt as Timestamp | undefined;
  return {
    ref: id,
    date: created?.toDate ? created.toDate().toISOString().slice(0, 10) : null,
    record: str(doc.publicRecord) || null,
    category: str(doc.category) || null,
    outcome: str(doc.outcome) || null
  };
}

export const submitComplaint = onCall(withCorrelation("submitComplaint", async (request: CallableRequest) => {
  const input = validateComplaint(request.data);
  const db = getFirestore();

  // Anti-abuse: N per IP per hour, counted in a transaction.
  const bucket = db.collection(COMPLAINT_RATE_COLLECTION).doc(rateBucketId(clientIp(request)));
  await db.runTransaction(async tx => {
    const snap = await tx.get(bucket);
    const count = (snap.get("count") as number | undefined) ?? 0;
    if (count >= MAX_COMPLAINTS_PER_IP_PER_HOUR) {
      throw new HttpsError(
        "resource-exhausted",
        "Too many submissions from this network. Please try again in an hour."
      );
    }
    tx.set(bucket, {
      count: count + 1,
      // Lets a Firestore TTL policy on `expireAt` clean the buckets up.
      expireAt: Timestamp.fromMillis(Date.now() + 2 * 60 * 60 * 1000)
    });
  });

  const ref = makeReference();
  const secret = makeReceiptSecret();
  await db.collection(COMPLAINTS_COLLECTION).doc(ref).set({
    ...input,
    ref,
    secretHash: sha256(secret),
    status: "received",
    // Set by the operator when triaging; only these three plus date and
    // publicRecord are ever shown on the public register.
    category: null,
    outcome: null,
    publicRecord: null,
    createdAt: FieldValue.serverTimestamp()
  });

  return { success: true, ref, secret, permalink: `/complaints/receipt/${ref}?k=${secret}` };
}));

export const getComplaintReceipt = onCall(
  withCorrelation(
    "getComplaintReceipt",
    withRateLimit(
      {
        endpoint: "getComplaintReceipt",
        policy: RATE_LIMIT_POLICIES.complaintReceipt.ip,
        dimensions: [
          {
            name: "ref",
            policy: RATE_LIMIT_POLICIES.complaintReceipt.target,
            key: (req: CallableRequest) =>
              typeof req.data?.ref === "string" && req.data.ref.trim()
                ? req.data.ref.trim()
                : null
          }
        ]
      },
      async (request: CallableRequest) => {
        const ref = request.data?.ref;
        const secret = request.data?.secret;
        if (!isValidReference(ref) || typeof secret !== "string") {
          throw new HttpsError("not-found", "Receipt not found.");
        }
        const snap = await getFirestore().collection(COMPLAINTS_COLLECTION).doc(ref).get();
        // Same error whether the reference or the secret is wrong.
        if (!snap.exists || !secretMatches(secret, snap.get("secretHash"))) {
          throw new HttpsError("not-found", "Receipt not found.");
        }
        const d = snap.data() as Record<string, unknown>;
        const created = d.createdAt as Timestamp | undefined;
        return {
          ref,
          receivedAt: created?.toDate ? created.toDate().toISOString() : null,
          status: str(d.status) || "received",
          outcome: str(d.outcome) || null,
          who: d.who,
          contact: d.contact,
          record: d.record,
          wrong: d.wrong,
          harm: d.harm,
          remedy: d.remedy,
          language: d.language,
          publishConsent: d.publishConsent === true
        };
      }
    )
  )
);

export const getPublicComplaints = onCall(
  withCorrelation(
    "getPublicComplaints",
    withRateLimit(
      {
        endpoint: "getPublicComplaints",
        policy: RATE_LIMIT_POLICIES.publicComplaints.ip
      },
      async () => {
        const snap = await getFirestore()
          .collection(COMPLAINTS_COLLECTION)
          .where("publishConsent", "==", true)
          .where("status", "==", "decided")
          .limit(200)
          .get();
        const rows = snap.docs
          .map(d => toPublicRow(d.id, d.data()))
          .sort((a, b) => String(b.date).localeCompare(String(a.date)));
        return { rows };
      }
    )
  )
);
