import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  VIEWPORT_PROFILES,
  PERSONA_CONTRACTS,
  resolveViewportProfile,
  requirePersonaCredentials,
  evidencePathFor,
  evaluateDomAuditReport
} from "../e2e/helpers/personaHarness.js";
import {
  E2E_ORG_ID,
  E2E_MODEL_ID,
  E2E_CFO_ACTION_ID,
  E2E_UNAUTHORIZED_MODEL_ID,
  resolveSeedCredentials,
  buildE2eSeedPlan
} from "../../scripts/e2eSeedPlan.mjs";

describe("todo541: E2E Multi-Role Persona & Full-Screen DOM Validation Harness", () => {
  it("resolves Desktop and Mobile viewport profiles deterministically", () => {
    expect(VIEWPORT_PROFILES.desktop).toMatchObject({
      id: "desktop",
      width: 1440,
      height: 1000,
      isMobile: false
    });
    expect(VIEWPORT_PROFILES.mobile).toMatchObject({
      id: "mobile",
      width: 390,
      height: 844,
      isMobile: true,
      hasTouch: true
    });

    expect(resolveViewportProfile("chromium", { width: 1440, height: 1000 })).toEqual(
      VIEWPORT_PROFILES.desktop
    );
    expect(resolveViewportProfile("mobile-chromium", { width: 390, height: 844 })).toEqual(
      VIEWPORT_PROFILES.mobile
    );
    expect(resolveViewportProfile("custom", { width: 375, height: 812 })).toEqual(
      VIEWPORT_PROFILES.mobile
    );
    expect(resolveViewportProfile("custom", { width: 1280, height: 800 })).toEqual(
      VIEWPORT_PROFILES.desktop
    );
  });

  it("derives deterministic CFO and Funder credentials from TEST_USER_* and honors explicit overrides", () => {
    const baseOnlyEnv = {
      TEST_USER_EMAIL: "viewer@demo-mipa.local",
      TEST_USER_PASSWORD: "e2e-run-secret"
    };

    expect(requirePersonaCredentials("viewer", baseOnlyEnv)).toEqual({
      personaId: "viewer",
      email: "viewer@demo-mipa.local",
      password: "e2e-run-secret"
    });
    expect(requirePersonaCredentials("cfo", baseOnlyEnv)).toEqual({
      personaId: "cfo",
      email: "cfo@demo-mipa.local",
      password: "cfo-e2e-run-secret"
    });
    expect(requirePersonaCredentials("funder", baseOnlyEnv)).toEqual({
      personaId: "funder",
      email: "funder@demo-mipa.local",
      password: "funder-e2e-run-secret"
    });

    const explicitEnv = {
      ...baseOnlyEnv,
      TEST_CFO_EMAIL: "custom-cfo@demo-mipa.local",
      TEST_CFO_PASSWORD: "pw-custom-cfo",
      TEST_FUNDER_EMAIL: "custom-funder@demo-mipa.local",
      TEST_FUNDER_PASSWORD: "pw-custom-funder"
    };

    expect(requirePersonaCredentials("cfo", explicitEnv)).toEqual({
      personaId: "cfo",
      email: "custom-cfo@demo-mipa.local",
      password: "pw-custom-cfo"
    });
    expect(requirePersonaCredentials("funder", explicitEnv)).toEqual({
      personaId: "funder",
      email: "custom-funder@demo-mipa.local",
      password: "pw-custom-funder"
    });

    expect(() => requirePersonaCredentials("unknown", baseOnlyEnv)).toThrow(/Unknown E2E persona/);
    expect(() =>
      requirePersonaCredentials("viewer", { TEST_USER_EMAIL: "", TEST_USER_PASSWORD: "pw" })
    ).toThrow(/TEST_USER_EMAIL/);
    expect(() =>
      requirePersonaCredentials("viewer", { TEST_USER_EMAIL: "v@demo.local", TEST_USER_PASSWORD: "  " })
    ).toThrow(/TEST_USER_PASSWORD/);
    expect(() =>
      requirePersonaCredentials("cfo", { TEST_USER_EMAIL: "invalid-email", TEST_USER_PASSWORD: "pw" })
    ).toThrow(/TEST_USER_EMAIL/);
    expect(() =>
      requirePersonaCredentials("cfo", { ...baseOnlyEnv, TEST_CFO_EMAIL: "c@demo.local" })
    ).toThrow(/TEST_CFO_EMAIL and TEST_CFO_PASSWORD/);
    expect(() =>
      requirePersonaCredentials("funder", { ...baseOnlyEnv, TEST_FUNDER_PASSWORD: "pw" })
    ).toThrow(/TEST_FUNDER_EMAIL and TEST_FUNDER_PASSWORD/);
  });

  it("constructs deterministic viewport-partitioned screenshot paths and persona contracts", () => {
    const p = evidencePathFor({
      baseDir: "/tmp/evidence",
      viewportId: "mobile",
      personaId: "cfo",
      stepSlug: "03_actions_governance"
    });
    expect(p).toBe(path.join("/tmp/evidence", "mobile", "cfo_03_actions_governance.png"));

    expect(PERSONA_CONTRACTS.funder.forbiddenControls).toContain("Model settings");
    expect(PERSONA_CONTRACTS.cfo.allowedControls).toContain("Approve");
    expect(PERSONA_CONTRACTS.guest.id).toBe("guest");
  });

  describe("evaluateDomAuditReport", () => {
    const cleanDesktopSnapshot = {
      viewportWidth: 1440,
      viewportHeight: 1000,
      scrollWidth: 1440,
      scrollHeight: 2100,
      bodyTextLength: 420,
      landmarkFound: true,
      brokenImages: [],
      pageErrors: [],
      requiredSelectors: [
        { selector: "#dependencyGraph", found: true, visible: true, width: 800, height: 600 }
      ],
      forbiddenSelectors: [
        { selector: "[data-testid='no-model-access']", found: false, visible: false, count: 0 }
      ]
    };

    const cleanMobileSnapshot = {
      ...cleanDesktopSnapshot,
      viewportWidth: 390,
      viewportHeight: 844,
      scrollWidth: 390,
      scrollHeight: 1850,
      requiredSelectors: [
        { selector: ".graph-floating-toolbar", found: true, visible: true, width: 350, height: 84 }
      ]
    };

    it("passes clean Desktop and Mobile full-screen DOM snapshots", () => {
      const desktopReport = evaluateDomAuditReport(cleanDesktopSnapshot, { maxOverflowPx: 2 });
      expect(desktopReport.ok).toBe(true);
      expect(desktopReport.violations).toEqual([]);
      expect(desktopReport.metrics.horizontalOverflowPx).toBe(0);

      const mobileReport = evaluateDomAuditReport(cleanMobileSnapshot, { maxOverflowPx: 2 });
      expect(mobileReport.ok).toBe(true);
      expect(mobileReport.violations).toEqual([]);
      expect(mobileReport.metrics.horizontalOverflowPx).toBe(0);
    });

    it("flags horizontal viewport overflow on Desktop or Mobile and reports offenders", () => {
      const report = evaluateDomAuditReport(
        {
          ...cleanMobileSnapshot,
          scrollWidth: 460,
          overflowOffenders: ["svg#actionsChartSvg (right=1000px, width=1000px)"]
        },
        { maxOverflowPx: 2 }
      );
      expect(report.ok).toBe(false);
      expect(report.metrics.horizontalOverflowPx).toBe(70);
      expect(report.violations.some((v) => v.includes("Horizontal overflow"))).toBe(true);
      expect(report.violations.some((v) => v.includes("svg#actionsChartSvg"))).toBe(true);
    });

    it("flags broken visible images, missing landmarks, empty body text, and pageerrors", () => {
      const report = evaluateDomAuditReport({
        viewportWidth: 1440,
        viewportHeight: 1000,
        scrollWidth: 1440,
        scrollHeight: 1000,
        bodyTextLength: 5,
        landmarkFound: false,
        brokenImages: ["/longecho/missing.svg"],
        pageErrors: ["TypeError: Cannot read properties of null"],
        requiredSelectors: [],
        forbiddenSelectors: []
      });

      expect(report.ok).toBe(false);
      expect(report.violations.length).toBe(4);
      expect(report.violations.some((v) => v.includes("Insufficient rendered body text"))).toBe(true);
      expect(report.violations.some((v) => v.includes("landmark"))).toBe(true);
      expect(report.violations.some((v) => v.includes("Broken visible images"))).toBe(true);
      expect(report.violations.some((v) => v.includes("Uncaught pageerror"))).toBe(true);
    });

    it("flags missing/zero-box required selectors and visible forbidden selectors", () => {
      const report = evaluateDomAuditReport({
        ...cleanDesktopSnapshot,
        requiredSelectors: [
          { selector: "#dependencyGraph", found: true, visible: true, width: 0, height: 0 }
        ],
        forbiddenSelectors: [
          { selector: "[data-testid='model-readonly-banner']", found: true, visible: true, count: 1 }
        ]
      });

      expect(report.ok).toBe(false);
      expect(report.violations).toHaveLength(2);
      expect(report.violations[0]).toContain("Required selector missing or invisible");
      expect(report.violations[1]).toContain("Forbidden selector is visible");
    });
  });

  describe("scripts/e2eSeedPlan.mjs", () => {
    it("fails loudly on missing base credentials, malformed email, or half-set overrides", () => {
      expect(() =>
        resolveSeedCredentials({
          TEST_USER_EMAIL: "v@demo.local"
        })
      ).toThrow(/TEST_USER_PASSWORD/);

      expect(() =>
        resolveSeedCredentials({
          TEST_USER_EMAIL: "missing-at-sign",
          TEST_USER_PASSWORD: "pw"
        })
      ).toThrow(/TEST_USER_EMAIL/);

      expect(() =>
        resolveSeedCredentials({
          TEST_USER_EMAIL: "v@demo.local",
          TEST_USER_PASSWORD: "pw",
          TEST_CFO_EMAIL: "c@demo.local"
        })
      ).toThrow(/TEST_CFO_EMAIL and TEST_CFO_PASSWORD/);
    });

    it("enforces strict role separation between CFO, Viewer, and external Funder", () => {
      const entries = buildE2eSeedPlan({
        viewer: { uid: "uid-viewer", email: "viewer@demo-mipa.local" },
        cfo: { uid: "uid-cfo", email: "cfo@demo-mipa.local" },
        funder: { uid: "uid-funder", email: "Funder@Demo-Mipa.Local" }
      });
      const byPath = Object.fromEntries(entries.map((e) => [e.path, e.data]));

      const org = byPath[`orgs/${E2E_ORG_ID}`];
      expect(org.superAdmins).toEqual(["uid-cfo"]);
      expect(org.admins).toEqual(["uid-cfo"]);
      expect(org.users).toContain("uid-cfo");
      expect(org.users).toContain("uid-viewer");
      // External Funder stakeholder viewer must never consume an org member seat
      expect(org.users).not.toContain("uid-funder");
      expect(byPath[`orgs/${E2E_ORG_ID}/members/uid-funder`]).toBeUndefined();

      const model = byPath[`models/${E2E_MODEL_ID}`];
      expect(model.owners.users).toEqual(["uid-cfo"]);
      expect(model.editors.users).toEqual(["uid-cfo"]);
      expect(model.viewers.org).toEqual([E2E_ORG_ID]);
      expect(model.viewers.emails).toEqual(["funder@demo-mipa.local"]);
      expect(model.editors.users).not.toContain("uid-viewer");
      expect(model.editors.users).not.toContain("uid-funder");
      expect(model.roleNodes.averageEffortCostPerHour).toBe("node_hourly_cost");
      expect(byPath[`models/${E2E_MODEL_ID}/nodes/node_hourly_cost`].isHourlyCost).toBe(true);

      const cfoAction = byPath[`actions/${E2E_CFO_ACTION_ID}`];
      expect(cfoAction.orgId).toBe(E2E_ORG_ID);
      expect(cfoAction.actionMchState.value).toBe("to_approve");
      expect(cfoAction.ownDirectCost).toBe(50000);
      expect(cfoAction.actionLeverage).toBeGreaterThan(0);
      expect(Number.isFinite(cfoAction.totalRoi)).toBe(true);

      expect(byPath[`models/${E2E_UNAUTHORIZED_MODEL_ID}`]).toBeDefined();
      expect(byPath["adHocDocs/exchangeRates"]).toBeDefined();
      expect(byPath["adHocDocs/appSummary"]).toBeDefined();
    });
  });

  describe("Playwright, CI, and Responsive CSS Guardrails", () => {
    it("configures both Desktop (1440x1000) and Mobile (390x844) Chromium projects", () => {
      const root = process.cwd();
      const pwConfig = fs.readFileSync(path.join(root, "playwright.config.js"), "utf8");
      expect(pwConfig).toContain('name: "chromium"');
      expect(pwConfig).toContain('name: "mobile-chromium"');
      expect(pwConfig).toContain("width: 1440, height: 1000");
      expect(pwConfig).toContain("width: 390, height: 844");
      expect(pwConfig).toContain('browserName: "chromium"');
      expect(pwConfig).toContain("isMobile: true");
      expect(pwConfig).toContain("hasTouch: true");
    });

    it("covers Funder and CFO walkthroughs with fullPage screenshots and zero flaky sleeps", () => {
      const root = process.cwd();
      const spec = fs.readFileSync(path.join(root, "test/e2e/user-funnel.spec.js"), "utf8");
      const helper = fs.readFileSync(
        path.join(root, "test/e2e/helpers/personaHarness.js"),
        "utf8"
      );

      expect(spec).toContain("Funder Persona Journey");
      expect(spec).toContain("CFO Persona Journey");
      expect(spec).not.toContain("waitForTimeout(");
      expect(spec).not.toContain("test.skip(");
      expect(helper).toContain("fullPage: true");
    });

    it("configures base E2E credentials and emulator seed invocation in GitHub Actions CI workflow", () => {
      const root = process.cwd();
      const ciWorkflow = fs.readFileSync(path.join(root, ".github/workflows/node.js.yml"), "utf8");
      expect(ciWorkflow).toContain("TEST_USER_EMAIL:");
      expect(ciWorkflow).toContain("TEST_USER_PASSWORD:");
      expect(ciWorkflow).toContain("node scripts/seed-e2e-emulator.mjs && npm run test:e2e");
    });

    it("bounds and wraps .graph-floating-toolbar so mobile viewports do not overflow", () => {
      const root = process.cwd();
      const scss = fs.readFileSync(path.join(root, "src/css/app.scss"), "utf8");
      const match = scss.match(/\.graph-floating-toolbar\s*\{([^}]*)\}/);
      expect(match).not.toBeNull();
      expect(match[1]).toContain("flex-wrap: wrap");
      expect(match[1]).toContain("max-width: calc(100% - 24px)");
    });

    it("guards against strict-mode dossier locator regressions and responsive SVG/page overflow", () => {
      const root = process.cwd();
      const spec = fs.readFileSync(path.join(root, "test/e2e/user-funnel.spec.js"), "utf8");
      expect(spec).toContain('page.locator(".dossier-table").first()');
      expect(spec).not.toContain('page.locator(".dossier-table tbody tr")');

      const actionsChart = fs.readFileSync(
        path.join(root, "src/components/Actions/ActionsChart.vue"),
        "utf8"
      );
      expect(actionsChart).toContain('"viewBox"');
      expect(actionsChart).toContain('"max-width", "100%"');
      expect(actionsChart).toContain("getDirectCost");

      const responsify = fs.readFileSync(
        path.join(root, "src/utils/util-responsify-svg.js"),
        "utf8"
      );
      expect(responsify).toContain('"preserveAspectRatio"');
      expect(responsify).not.toContain("perserveAspectRatio");

      const membersPage = fs.readFileSync(
        path.join(root, "src/pages/PageOrgMembers.vue"),
        "utf8"
      );
      expect(membersPage).not.toContain('class="row items-center justify-between no-wrap"');
    });
  });
});
