import fs from "node:fs";
import path from "node:path";
import { resolveSeedCredentials } from "../../../scripts/e2eSeedPlan.mjs";

export const VIEWPORT_PROFILES = {
  desktop: {
    id: "desktop",
    label: "Desktop",
    width: 1440,
    height: 1000,
    isMobile: false,
    hasTouch: false,
    maxOverflowPx: 2
  },
  mobile: {
    id: "mobile",
    label: "Mobile",
    width: 390,
    height: 844,
    isMobile: true,
    hasTouch: true,
    maxOverflowPx: 2
  }
};

export function resolveViewportProfile(projectName, viewport) {
  const normalizedProject = String(projectName || "").toLowerCase();
  if (
    normalizedProject.includes("mobile") ||
    (viewport && typeof viewport.width === "number" && viewport.width < 600)
  ) {
    return VIEWPORT_PROFILES.mobile;
  }
  return VIEWPORT_PROFILES.desktop;
}

export const PERSONA_ENV_MAP = {
  viewer: {
    emailEnv: "TEST_USER_EMAIL",
    passwordEnv: "TEST_USER_PASSWORD"
  },
  cfo: {
    emailEnv: "TEST_CFO_EMAIL",
    passwordEnv: "TEST_CFO_PASSWORD"
  },
  funder: {
    emailEnv: "TEST_FUNDER_EMAIL",
    passwordEnv: "TEST_FUNDER_PASSWORD"
  }
};

export const PERSONA_CONTRACTS = {
  guest: {
    id: "guest",
    role: "Unauthenticated Visitor",
    allowedControls: ["landing-playground", "landing-demo-link", "auth-form"],
    forbiddenControls: ["model-editor-toolbar", "org-admin-panel"],
    evidencePrefix: "guest"
  },
  funder: {
    id: "funder",
    role: "External Stakeholder Viewer & Grant Evaluator",
    allowedControls: [
      "leverage-playground",
      "public-dossier",
      "model-readonly-banner",
      "model-ask-more-access-btn",
      "model-calc-status-strip",
      "dependencyGraph"
    ],
    forbiddenControls: [
      "Model settings",
      "Draft with AI",
      "Add factor",
      "Ingest data",
      "getting-started-card"
    ],
    evidencePrefix: "funder"
  },
  cfo: {
    id: "cfo",
    role: "Org SuperAdmin, Model Editor & Financial Governance",
    allowedControls: [
      "orgs-workspace",
      "dependencyGraph",
      "model-calc-status-strip",
      "getting-started-card",
      "Calculate",
      "Model settings",
      "Draft with AI",
      "Add factor",
      "Add action",
      "Decision brief",
      "Approve",
      "Reject",
      "seat-usage-card",
      "Invite"
    ],
    forbiddenControls: ["model-readonly-banner", "no-model-access"],
    evidencePrefix: "cfo"
  },
  viewer: {
    id: "viewer",
    role: "Org-Level Stakeholder Viewer",
    allowedControls: ["dependencyGraph", "model-readonly-banner", "model-calc-status-strip"],
    forbiddenControls: ["Model settings", "Draft with AI", "Add factor", "getting-started-card"],
    evidencePrefix: "viewer"
  }
};

export function requirePersonaCredentials(personaId, env = process.env) {
  const mapping = PERSONA_ENV_MAP[personaId];
  if (!mapping) {
    throw new Error(`Unknown E2E persona '${personaId}'. Expected one of: ${Object.keys(PERSONA_ENV_MAP).join(", ")}`);
  }
  const resolved = resolveSeedCredentials(env);
  const creds = resolved[personaId];

  return {
    personaId,
    email: creds.email,
    password: creds.password
  };
}

export function evidencePathFor({ baseDir, viewportId, personaId, stepSlug }) {
  return path.join(baseDir, viewportId, `${personaId}_${stepSlug}.png`);
}

export function evaluateDomAuditReport(snapshot, rules = {}) {
  const violations = [];
  const data = snapshot && typeof snapshot === "object" ? snapshot : {};
  const maxOverflowPx = typeof rules.maxOverflowPx === "number" ? rules.maxOverflowPx : 2;
  const minBodyTextLength = typeof rules.minBodyTextLength === "number" ? rules.minBodyTextLength : 20;

  const viewportWidth = Number(data.viewportWidth || 0);
  const viewportHeight = Number(data.viewportHeight || 0);
  const scrollWidth = Number(data.scrollWidth || 0);
  const scrollHeight = Number(data.scrollHeight || 0);
  const bodyTextLength = Number(data.bodyTextLength || 0);
  const horizontalOverflowPx = Math.max(0, scrollWidth - viewportWidth);

  if (!(viewportWidth > 0 && viewportHeight > 0)) {
    violations.push(`Invalid viewport dimensions: ${viewportWidth}x${viewportHeight}`);
  }

  if (viewportWidth > 0 && horizontalOverflowPx > maxOverflowPx) {
    const offenders = Array.isArray(data.overflowOffenders) ? data.overflowOffenders : [];
    const offenderSuffix = offenders.length > 0 ? `; offenders: ${offenders.join(", ")}` : "";
    violations.push(
      `Horizontal overflow detected: scrollWidth=${scrollWidth}px exceeds viewportWidth=${viewportWidth}px by ${horizontalOverflowPx}px (limit ${maxOverflowPx}px)${offenderSuffix}`
    );
  }

  if (bodyTextLength < minBodyTextLength) {
    violations.push(`Insufficient rendered body text: ${bodyTextLength} chars (minimum ${minBodyTextLength})`);
  }

  if (!data.landmarkFound) {
    violations.push("Primary application landmark (.q-page, main, or #q-app) is missing or not visible");
  }

  const brokenImages = Array.isArray(data.brokenImages) ? data.brokenImages : [];
  if (brokenImages.length > 0) {
    violations.push(`Broken visible images detected: ${brokenImages.join(", ")}`);
  }

  const pageErrors = Array.isArray(data.pageErrors) ? data.pageErrors : [];
  if (pageErrors.length > 0) {
    violations.push(`Uncaught pageerror(s) detected: ${pageErrors.join(" | ")}`);
  }

  const requiredResults = Array.isArray(data.requiredSelectors) ? data.requiredSelectors : [];
  for (const entry of requiredResults) {
    if (!entry.found || !entry.visible || !(entry.width > 0 && entry.height > 0)) {
      violations.push(
        `Required selector missing or invisible: ${entry.selector} (found=${Boolean(entry.found)}, visible=${Boolean(entry.visible)}, box=${entry.width || 0}x${entry.height || 0})`
      );
    }
  }

  const forbiddenResults = Array.isArray(data.forbiddenSelectors) ? data.forbiddenSelectors : [];
  for (const entry of forbiddenResults) {
    if (entry.visible) {
      violations.push(`Forbidden selector is visible: ${entry.selector}`);
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    metrics: {
      viewportWidth,
      viewportHeight,
      scrollWidth,
      scrollHeight,
      horizontalOverflowPx,
      bodyTextLength
    }
  };
}

export function attachRuntimeErrorCollector(page) {
  const errors = [];
  page.on("pageerror", (err) => {
    errors.push(err && err.message ? err.message : String(err));
  });
  return {
    getErrors: () => [...errors],
    clear: () => {
      errors.length = 0;
    }
  };
}

export async function signInPersona(page, expect, credentials) {
  await page.goto("/auth?tab=login", { waitUntil: "load" });
  const emailField = page.locator("input[type=email]").first();
  const passwordField = page.locator("input[type=password]").first();
  await expect(emailField).toBeVisible({ timeout: 15000 });
  await expect(passwordField).toBeVisible({ timeout: 15000 });

  await emailField.fill(credentials.email);
  await passwordField.fill(credentials.password);
  const submitBtn = page
    .locator("button[type=submit], button")
    .filter({ hasText: /Sign in|登入/i })
    .first();
  await submitBtn.click();

  await expect(page).not.toHaveURL(/\/auth\b/, { timeout: 15000 });
}

export async function collectFullScreenDomSnapshot(
  page,
  { requiredSelectors = [], forbiddenSelectors = [], pageErrors = [] } = {}
) {
  const domMetrics = await page.evaluate(
    ({ reqSelectors, forbSelectors }) => {
      function isElementVisible(el) {
        if (!el) return { found: false, visible: false, width: 0, height: 0 };
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        const visible =
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          Number(style.opacity || "1") > 0 &&
          rect.width > 0 &&
          rect.height > 0;
        return {
          found: true,
          visible,
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        };
      }

      const landmarkSelectors = [".q-page", "main", "#q-app"];
      let landmarkFound = false;
      for (const sel of landmarkSelectors) {
        const el = document.querySelector(sel);
        const state = isElementVisible(el);
        if (state.found && state.visible) {
          landmarkFound = true;
          break;
        }
      }

      const brokenImages = [];
      for (const img of Array.from(document.querySelectorAll("img"))) {
        const rect = img.getBoundingClientRect();
        const style = window.getComputedStyle(img);
        const displayed =
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          rect.width > 0 &&
          rect.height > 0;
        if (displayed && img.complete && img.naturalWidth === 0) {
          brokenImages.push(img.getAttribute("src") || img.getAttribute("alt") || "unknown-img");
        }
      }

      const requiredResults = reqSelectors.map((selector) => {
        const matches = Array.from(document.querySelectorAll(selector));
        const visibleMatch = matches.find((el) => isElementVisible(el).visible);
        const target = visibleMatch || matches[0] || null;
        return { selector, ...isElementVisible(target) };
      });

      const forbiddenResults = forbSelectors.map((selector) => {
        const matches = Array.from(document.querySelectorAll(selector));
        const visibleMatch = matches.find((el) => isElementVisible(el).visible);
        return {
          selector,
          found: matches.length > 0,
          visible: Boolean(visibleMatch),
          count: matches.length
        };
      });

      const docEl = document.documentElement;
      const bodyText = document.body ? document.body.innerText.trim() : "";
      const scrollWidth = docEl ? docEl.scrollWidth : window.innerWidth;
      const overflowOffenders = [];
      if (scrollWidth > window.innerWidth) {
        for (const el of Array.from(document.querySelectorAll("*"))) {
          if (overflowOffenders.length >= 5) break;
          const rect = el.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0 && rect.right > window.innerWidth + 1) {
            const tag = el.tagName ? el.tagName.toLowerCase() : "el";
            const idPart = el.id ? `#${el.id}` : "";
            const cls =
              typeof el.className === "string" && el.className.trim()
                ? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}`
                : "";
            overflowOffenders.push(
              `${tag}${idPart}${cls} (right=${Math.round(rect.right)}px, width=${Math.round(rect.width)}px)`
            );
          }
        }
      }

      return {
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        scrollWidth,
        scrollHeight: docEl ? docEl.scrollHeight : window.innerHeight,
        bodyTextLength: bodyText.length,
        landmarkFound,
        brokenImages,
        overflowOffenders,
        requiredSelectors: requiredResults,
        forbiddenSelectors: forbiddenResults
      };
    },
    { reqSelectors: requiredSelectors, forbSelectors: forbiddenSelectors }
  );

  return {
    ...domMetrics,
    pageErrors: Array.isArray(pageErrors) ? [...pageErrors] : []
  };
}

export async function captureAndValidateStep(
  page,
  expect,
  {
    screenshotPath,
    legacyScreenshotPath = null,
    viewportProfile,
    requiredSelectors = [],
    forbiddenSelectors = [],
    pageErrors = [],
    maxOverflowPx,
    minBodyTextLength
  }
) {
  const dir = path.dirname(screenshotPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const snapshot = await collectFullScreenDomSnapshot(page, {
    requiredSelectors,
    forbiddenSelectors,
    pageErrors
  });

  const overflowLimit =
    typeof maxOverflowPx === "number"
      ? maxOverflowPx
      : viewportProfile && typeof viewportProfile.maxOverflowPx === "number"
      ? viewportProfile.maxOverflowPx
      : 2;

  const report = evaluateDomAuditReport(snapshot, {
    maxOverflowPx: overflowLimit,
    minBodyTextLength
  });

  expect(report.violations, `Full-screen DOM audit violations for ${screenshotPath}`).toEqual([]);

  await page.screenshot({ path: screenshotPath, fullPage: true });
  expect(fs.existsSync(screenshotPath), `Screenshot missing at ${screenshotPath}`).toBe(true);
  expect(fs.statSync(screenshotPath).size, `Screenshot empty at ${screenshotPath}`).toBeGreaterThan(0);

  if (legacyScreenshotPath) {
    const legacyDir = path.dirname(legacyScreenshotPath);
    if (!fs.existsSync(legacyDir)) {
      fs.mkdirSync(legacyDir, { recursive: true });
    }
    fs.copyFileSync(screenshotPath, legacyScreenshotPath);
    expect(fs.existsSync(legacyScreenshotPath)).toBe(true);
  }

  return report;
}
