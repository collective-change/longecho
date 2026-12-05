export const E2E_ORG_ID = "ZpZkSmHRzIpI2CvnR9Lh";
export const E2E_ORG_SLUG = "mipa-ops";
export const E2E_MODEL_ID = "ZpZkSmHRzIpI2CvnR9Lh";
export const E2E_UNAUTHORIZED_ORG_ID = "org-unauthorized";
export const E2E_UNAUTHORIZED_MODEL_ID = "model-unauthorized";
export const E2E_CFO_ACTION_ID = "action_cfo_1";

function resolveDerivedOrExplicit(source, prefix, emailKey, passwordKey, domain, basePassword) {
  const rawEmail = source[emailKey];
  const rawPassword = source[passwordKey];
  const hasEmail = typeof rawEmail === "string" && rawEmail.trim().length > 0;
  const hasPassword = typeof rawPassword === "string" && rawPassword.trim().length > 0;

  if (hasEmail !== hasPassword) {
    throw new Error(
      `Both ${emailKey} and ${passwordKey} must be set together when overriding the '${prefix}' E2E persona`
    );
  }

  if (hasEmail && hasPassword) {
    return {
      email: rawEmail.trim(),
      password: rawPassword.trim()
    };
  }

  return {
    email: `${prefix}@${domain}`,
    password: `${prefix}-${basePassword}`
  };
}

/**
 * Resolve and validate E2E credentials for all seeded personas from env.
 * Requires TEST_USER_EMAIL and TEST_USER_PASSWORD (fails loudly if missing/blank or malformed).
 * CFO and Funder credentials may be explicitly overridden (both env vars required together)
 * or deterministically derived from TEST_USER_EMAIL's domain and TEST_USER_PASSWORD.
 */
export function resolveSeedCredentials(env = process.env) {
  const source = env && typeof env === "object" ? env : {};
  const missing = [];
  const rawBaseEmail = source.TEST_USER_EMAIL;
  const rawBasePassword = source.TEST_USER_PASSWORD;

  if (typeof rawBaseEmail !== "string" || !rawBaseEmail.trim()) {
    missing.push("TEST_USER_EMAIL");
  }
  if (typeof rawBasePassword !== "string" || !rawBasePassword.trim()) {
    missing.push("TEST_USER_PASSWORD");
  }
  if (missing.length > 0) {
    throw new Error(
      `Missing required E2E seed environment variable(s): ${missing.join(", ")}`
    );
  }

  const baseEmail = rawBaseEmail.trim();
  const basePassword = rawBasePassword.trim();
  const atIdx = baseEmail.indexOf("@");
  if (atIdx <= 0 || atIdx >= baseEmail.length - 1) {
    throw new Error(
      `TEST_USER_EMAIL must be a valid email address with @domain (received '${baseEmail}')`
    );
  }
  const domain = baseEmail.slice(atIdx + 1).toLowerCase();

  return {
    viewer: { email: baseEmail, password: basePassword },
    cfo: resolveDerivedOrExplicit(
      source,
      "cfo",
      "TEST_CFO_EMAIL",
      "TEST_CFO_PASSWORD",
      domain,
      basePassword
    ),
    funder: resolveDerivedOrExplicit(
      source,
      "funder",
      "TEST_FUNDER_EMAIL",
      "TEST_FUNDER_PASSWORD",
      domain,
      basePassword
    )
  };
}

function validatePersonaAccount(label, account) {
  if (!account || typeof account !== "object") {
    throw new Error(`Seed persona '${label}' must be an object with uid and email`);
  }
  const uid = typeof account.uid === "string" ? account.uid.trim() : "";
  const email = typeof account.email === "string" ? account.email.trim() : "";
  if (!uid || !email) {
    throw new Error(`Seed persona '${label}' requires non-empty uid and email`);
  }
  return { uid, email };
}

/**
 * Build deterministic Firestore document entries for Viewer, CFO, and Funder personas.
 */
export function buildE2eSeedPlan({ viewer, cfo, funder }) {
  const v = validatePersonaAccount("viewer", viewer);
  const c = validatePersonaAccount("cfo", cfo);
  const f = validatePersonaAccount("funder", funder);
  const funderNormalizedEmail = f.email.toLowerCase();

  return [
    {
      path: `users/${v.uid}`,
      data: {
        uid: v.uid,
        email: v.email,
        displayName: "E2E Viewer"
      }
    },
    {
      path: `users/${c.uid}`,
      data: {
        uid: c.uid,
        email: c.email,
        displayName: "E2E CFO"
      }
    },
    {
      path: `users/${f.uid}`,
      data: {
        uid: f.uid,
        email: f.email,
        displayName: "E2E Funder"
      }
    },
    {
      path: `orgs/${E2E_ORG_ID}`,
      data: {
        name: "Mipa Ops",
        nameSlug: E2E_ORG_SLUG,
        currency: "USD",
        goal: "Maximize mission impact per dollar deployed",
        // Strictly exclude external funder.uid so stakeholder viewing consumes 0 org seats.
        users: [c.uid, v.uid],
        superAdmins: [c.uid],
        admins: [c.uid],
        seatLimit: 5,
        subscriptionTier: "growth",
        subscriptionStatus: "active"
      }
    },
    {
      path: `orgs/${E2E_ORG_ID}/members/${c.uid}`,
      data: {
        role: "admin",
        email: c.email,
        displayName: "E2E CFO"
      }
    },
    {
      path: `orgs/${E2E_ORG_ID}/members/${v.uid}`,
      data: {
        role: "member",
        email: v.email,
        displayName: "E2E Viewer"
      }
    },
    {
      path: `models/${E2E_MODEL_ID}`,
      data: {
        name: "Mipa Ops Main Model",
        orgId: E2E_ORG_ID,
        isOrgMainModel: true,
        isPublic: false,
        owners: { users: [c.uid] },
        editors: { users: [c.uid] },
        viewers: {
          org: [E2E_ORG_ID],
          users: [],
          emails: [funderNormalizedEmail]
        },
        nodeGroups: [],
        roleNodes: { averageEffortCostPerHour: "node_hourly_cost" },
        simulationParams: {
          finalTimeNumber: 120,
          finalTimeUnit: "months",
          numTimeSteps: 120,
          orgWeightingFactor: 1,
          timeStepGrowthRate: 0,
          timeStepNumber: 1,
          timeStepUnit: "months",
          worldToOrgWeightingRatio: 0.5,
          worldWeightingFactor: 1
        }
      }
    },
    {
      path: `models/${E2E_MODEL_ID}/nodes/node_1`,
      data: {
        id: "node_1",
        name: "Operational Readiness",
        symbol: "readiness",
        symbolFormula: "100",
        sysFormula: "100",
        unit: "points",
        class: "input",
        influencers: [],
        influencees: ["node_long"],
        blockingInfluencers: [],
        unusedInfluencers: [],
        isNew: false
      }
    },
    {
      path: `models/${E2E_MODEL_ID}/nodes/node_2`,
      data: {
        id: "node_2",
        name: "Annual Program Budget",
        symbol: "budget",
        symbolFormula: "250000",
        sysFormula: "250000",
        unit: "USD",
        class: "input",
        influencers: [],
        influencees: [],
        blockingInfluencers: [],
        unusedInfluencers: [],
        isNew: false
      }
    },
    {
      path: `models/${E2E_MODEL_ID}/nodes/node_hourly_cost`,
      data: {
        id: "node_hourly_cost",
        name: "Average Hourly Cost of Work",
        symbol: "hourlyCost",
        symbolFormula: "50",
        sysFormula: "50",
        unit: "USD",
        class: "input",
        isHourlyCost: true,
        influencers: [],
        influencees: [],
        blockingInfluencers: [],
        unusedInfluencers: [],
        isNew: false
      }
    },
    {
      path: `models/${E2E_MODEL_ID}/nodes/node_short`,
      data: {
        id: "node_short",
        name: "Volunteers",
        symbol: "volunteers",
        symbolFormula: "50",
        sysFormula: "50",
        unit: "people",
        class: "input",
        influencers: [],
        influencees: ["node_long"],
        blockingInfluencers: [],
        unusedInfluencers: [],
        isNew: false
      }
    },
    {
      path: `models/${E2E_MODEL_ID}/nodes/node_long`,
      data: {
        id: "node_long",
        name: "Community Emergency Relief Distribution Capacity",
        symbol: "reliefCapacity",
        symbolFormula: "readiness + volunteers",
        sysFormula: "node_1 + node_short",
        unit: "kits",
        class: "output",
        influencers: ["node_1", "node_short"],
        influencees: [],
        blockingInfluencers: [],
        unusedInfluencers: [],
        isNew: false
      }
    },
    {
      path: `actions/${E2E_CFO_ACTION_ID}`,
      data: {
        title: "Expand Regional Cold-Chain Capacity",
        orgId: E2E_ORG_ID,
        notes: "Capital-efficient regional storage upgrade",
        isProject: false,
        actionMchState: { value: "to_approve" },
        useSimpleEstimateMethod: false,
        impacts: [],
        estSpending: 50000,
        spentAmount: 0,
        outstandingSpending: 50000,
        estEffortHrs: 120,
        effortCompletionPercentage: 0,
        effortCostPerHrType: "use_average",
        effortCostNodeId: null,
        customEffortCostPerHr: null,
        ownDirectCost: 50000,
        totalDirectCost: 50000,
        outstandingDirectCosts: 50000,
        marginalTotalBenefitNpv: 420000,
        marginalNetTotalBenefitNpv: 370000,
        marginalTotalCostNpv: 50000,
        totalRoi: 7.4,
        actionLeverage: 54.76,
        initiator: c.uid,
        responsiblePerson: c.uid,
        accountablePerson: c.uid
      }
    },
    {
      path: `models/${E2E_UNAUTHORIZED_MODEL_ID}`,
      data: {
        name: "Restricted Model",
        orgId: E2E_UNAUTHORIZED_ORG_ID,
        isOrgMainModel: true,
        isPublic: false,
        owners: { users: ["other-owner"] },
        editors: { users: ["other-owner"] },
        viewers: { org: [E2E_UNAUTHORIZED_ORG_ID], users: [], emails: [] },
        nodeGroups: []
      }
    },
    {
      path: "adHocDocs/exchangeRates",
      data: {
        base: "USD",
        rates: { USD: 1, TWD: 30, EUR: 0.92 }
      }
    },
    {
      path: "adHocDocs/appSummary",
      data: {
        promptToReloadNumber: 0
      }
    }
  ];
}
