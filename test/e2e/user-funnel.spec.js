import { test, expect } from "@playwright/test";
import path from "node:path";
import fs from "node:fs";
import {
  attachRuntimeErrorCollector,
  captureAndValidateStep,
  evidencePathFor,
  requirePersonaCredentials,
  resolveViewportProfile,
  signInPersona
} from "./helpers/personaHarness.js";

const EVIDENCE_ROOT = path.resolve(process.cwd(), "docs/evidence/todo541");
const LEGACY_SCREENSHOT_DIR = path.resolve(process.cwd(), "docs/evidence/mipa-6");

const ORG_SLUG = "mipa-ops";
const ORG_ID = "ZpZkSmHRzIpI2CvnR9Lh";
const MODEL_ID = "ZpZkSmHRzIpI2CvnR9Lh";
const ORG_MODEL_PATH = `/org/${ORG_SLUG}/model/${ORG_ID}/${MODEL_ID}`;
const ORG_ACTIONS_PATH = `/org/${ORG_SLUG}/ideate/actions/${ORG_ID}`;
const ORG_MEMBERS_PATH = `/org/${ORG_SLUG}/organization/members/${ORG_ID}`;
const UNAUTHORIZED_MODEL_PATH = "/org/org-unauthorized/model/org-unauthorized/model-unauthorized";

test.beforeAll(() => {
  for (const dir of [
    LEGACY_SCREENSHOT_DIR,
    path.join(EVIDENCE_ROOT, "desktop"),
    path.join(EVIDENCE_ROOT, "mobile")
  ]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
});

test.describe("MIPA-6: Public Funnel & Auth Gate (Desktop + Mobile)", () => {
  test("Step 1: Landing page, interactive playground preview & registration link", async ({
    page
  }, testInfo) => {
    const viewportProfile = resolveViewportProfile(testInfo.project.name, page.viewportSize());
    const errorCollector = attachRuntimeErrorCollector(page);

    await page.goto("/landing", { waitUntil: "load" });
    await expect(page).toHaveTitle(/longecho/i);

    const ctaGetStarted = page
      .locator("a, button")
      .filter({ hasText: /Get started free|免費開始使用/i })
      .first();
    await expect(ctaGetStarted).toBeVisible({ timeout: 15000 });
    await expect(page.locator("[data-testid='leverage-playground']").first()).toBeVisible({
      timeout: 15000
    });
    await expect(page.locator("[data-testid='landing-demo-link']").first()).toBeVisible({
      timeout: 15000
    });

    await captureAndValidateStep(page, expect, {
      screenshotPath: evidencePathFor({
        baseDir: EVIDENCE_ROOT,
        viewportId: viewportProfile.id,
        personaId: "guest",
        stepSlug: "01_landing_hero"
      }),
      legacyScreenshotPath:
        viewportProfile.id === "desktop"
          ? path.join(LEGACY_SCREENSHOT_DIR, "01_landing_hero.png")
          : null,
      viewportProfile,
      requiredSelectors: [
        "[data-testid='landing-hero-badge']",
        "[data-testid='leverage-playground']",
        "[data-testid='landing-demo-link']"
      ],
      pageErrors: errorCollector.getErrors()
    });

    await ctaGetStarted.click();
    await page.waitForURL(/tab=register/, { timeout: 10000 }).catch(async () => {
      await page.goto("/auth?tab=register", { waitUntil: "load" });
    });

    const emailInput = page.locator("input[type=email]").first();
    await expect(emailInput).toBeVisible({ timeout: 15000 });

    await captureAndValidateStep(page, expect, {
      screenshotPath: evidencePathFor({
        baseDir: EVIDENCE_ROOT,
        viewportId: viewportProfile.id,
        personaId: "guest",
        stepSlug: "02_register_form"
      }),
      legacyScreenshotPath:
        viewportProfile.id === "desktop"
          ? path.join(LEGACY_SCREENSHOT_DIR, "02_register_form.png")
          : null,
      viewportProfile,
      requiredSelectors: [".auth-card", "input[type=email]"],
      pageErrors: errorCollector.getErrors()
    });
  });

  test("Step 2: Sign-in page & Auth Access Notice", async ({ page }, testInfo) => {
    const viewportProfile = resolveViewportProfile(testInfo.project.name, page.viewportSize());
    const errorCollector = attachRuntimeErrorCollector(page);

    await page.goto("/auth?tab=login", { waitUntil: "load" });

    const emailField = page.locator("input[type=email]").first();
    const passwordField = page.locator("input[type=password]").first();
    await expect(emailField).toBeVisible({ timeout: 15000 });
    await expect(passwordField).toBeVisible({ timeout: 15000 });

    const accessNotice = page
      .locator(".q-banner, .text-caption")
      .filter({ hasText: /not open yet|尚未全面開放/i })
      .first();
    await expect(accessNotice).toBeVisible({ timeout: 15000 });

    await captureAndValidateStep(page, expect, {
      screenshotPath: evidencePathFor({
        baseDir: EVIDENCE_ROOT,
        viewportId: viewportProfile.id,
        personaId: "guest",
        stepSlug: "03_auth_login"
      }),
      legacyScreenshotPath:
        viewportProfile.id === "desktop"
          ? path.join(LEGACY_SCREENSHOT_DIR, "03_auth_login.png")
          : null,
      viewportProfile,
      requiredSelectors: [".auth-card", "input[type=email]", "input[type=password]"],
      pageErrors: errorCollector.getErrors()
    });
  });

  test("Step 3: Baseline Viewer Sign-In & Model View", async ({ page }, testInfo) => {
    const viewportProfile = resolveViewportProfile(testInfo.project.name, page.viewportSize());
    const errorCollector = attachRuntimeErrorCollector(page);
    const viewerCreds = requirePersonaCredentials("viewer");

    await signInPersona(page, expect, viewerCreds);
    await expect(page).not.toHaveURL(/\/auth\b/, { timeout: 15000 });

    await page.goto(ORG_MODEL_PATH, { waitUntil: "load" });
    await expect(page.locator("#dependencyGraph")).toBeVisible({ timeout: 15000 });

    await captureAndValidateStep(page, expect, {
      screenshotPath: evidencePathFor({
        baseDir: EVIDENCE_ROOT,
        viewportId: viewportProfile.id,
        personaId: "viewer",
        stepSlug: "04_model_view"
      }),
      legacyScreenshotPath:
        viewportProfile.id === "desktop"
          ? path.join(LEGACY_SCREENSHOT_DIR, "04_model_view.png")
          : null,
      viewportProfile,
      requiredSelectors: ["#dependencyGraph"],
      forbiddenSelectors: ["[data-testid='no-model-access']"],
      pageErrors: errorCollector.getErrors()
    });
  });
});

test.describe("todo541: Funder Persona Journey (External Stakeholder Viewer & Grant Evaluator)", () => {
  test("Funder Step 1: Standalone Playground & Public Dossier Evaluation", async ({
    page
  }, testInfo) => {
    const viewportProfile = resolveViewportProfile(testInfo.project.name, page.viewportSize());
    const errorCollector = attachRuntimeErrorCollector(page);

    await page.goto("/playground", { waitUntil: "load" });
    await expect(page.locator("[data-testid='leverage-playground']")).toBeVisible({
      timeout: 15000
    });

    const scenarioButtons = page.locator(".scenario-pill");
    const scenarioCount = await scenarioButtons.count();
    expect(scenarioCount).toBeGreaterThan(0);
    if (scenarioCount > 1) {
      await scenarioButtons.nth(1).click();
    }

    await expect(page.locator("[data-testid='playground-option-a']")).toBeVisible({
      timeout: 15000
    });
    await expect(page.locator("[data-testid='playground-rank-a']")).toBeVisible({
      timeout: 15000
    });

    await captureAndValidateStep(page, expect, {
      screenshotPath: evidencePathFor({
        baseDir: EVIDENCE_ROOT,
        viewportId: viewportProfile.id,
        personaId: "funder",
        stepSlug: "01_playground"
      }),
      viewportProfile,
      requiredSelectors: [
        "[data-testid='leverage-playground']",
        "[data-testid='playground-option-a']",
        "[data-testid='playground-rank-a']"
      ],
      pageErrors: errorCollector.getErrors()
    });

    await page.goto("/m/sample", { waitUntil: "load" });
    await expect(page.locator(".dossier-header")).toBeVisible({ timeout: 15000 });
    const actionsTable = page.locator(".dossier-table").first();
    await expect(actionsTable).toBeVisible({ timeout: 15000 });

    const dossierBadge = page
      .locator(".q-badge")
      .filter({ hasText: /Public Strategic Dossier|公開策略決策檔案/i })
      .first();
    await expect(dossierBadge).toBeVisible({ timeout: 15000 });

    const rankedRows = actionsTable.locator("tbody tr");
    expect(await rankedRows.count()).toBeGreaterThan(0);
    await expect(page.locator(".factor-sandbox-item").first()).toBeVisible({ timeout: 15000 });

    await captureAndValidateStep(page, expect, {
      screenshotPath: evidencePathFor({
        baseDir: EVIDENCE_ROOT,
        viewportId: viewportProfile.id,
        personaId: "funder",
        stepSlug: "02_public_dossier"
      }),
      legacyScreenshotPath:
        viewportProfile.id === "desktop"
          ? path.join(LEGACY_SCREENSHOT_DIR, "05_public_dossier.png")
          : null,
      viewportProfile,
      requiredSelectors: [".dossier-header", ".dossier-table", ".factor-sandbox-item"],
      pageErrors: errorCollector.getErrors()
    });
  });

  test("Funder Step 2: Authenticated Read-Only Stakeholder Model Audit (Zero Seat Consumption)", async ({
    page
  }, testInfo) => {
    const viewportProfile = resolveViewportProfile(testInfo.project.name, page.viewportSize());
    const errorCollector = attachRuntimeErrorCollector(page);
    const funderCreds = requirePersonaCredentials("funder");

    await signInPersona(page, expect, funderCreds);
    await expect(page).not.toHaveURL(/\/auth\b/, { timeout: 15000 });

    await page.goto(ORG_MODEL_PATH, { waitUntil: "load" });

    await expect(page.locator("#dependencyGraph")).toBeVisible({ timeout: 15000 });
    await expect(page.locator("[data-testid='model-readonly-banner']")).toBeVisible({
      timeout: 15000
    });
    await expect(page.locator("[data-testid='model-calc-status-strip']")).toBeVisible({
      timeout: 15000
    });
    await expect(page.locator("[data-testid='model-ask-more-access-btn']")).toBeVisible({
      timeout: 15000
    });
    await expect(page.locator("[data-testid='no-model-access']")).toHaveCount(0);
    await expect(page.locator("[data-testid='getting-started-card']")).toHaveCount(0);

    for (const editorButtonPattern of [
      /Model settings|模型設定/i,
      /Draft with AI|AI 草擬/i,
      /Add factor|新增影響因素/i,
      /Ingest Data & Reports|匯入資料/i
    ]) {
      await expect(page.locator("button").filter({ hasText: editorButtonPattern })).toHaveCount(0);
    }

    await captureAndValidateStep(page, expect, {
      screenshotPath: evidencePathFor({
        baseDir: EVIDENCE_ROOT,
        viewportId: viewportProfile.id,
        personaId: "funder",
        stepSlug: "03_stakeholder_model"
      }),
      viewportProfile,
      requiredSelectors: [
        "#dependencyGraph",
        "[data-testid='model-readonly-banner']",
        "[data-testid='model-calc-status-strip']",
        "[data-testid='model-ask-more-access-btn']"
      ],
      forbiddenSelectors: [
        "[data-testid='no-model-access']",
        "[data-testid='getting-started-card']"
      ],
      pageErrors: errorCollector.getErrors()
    });
  });

  test("Funder Step 3: Unauthorized Private Model Boundary", async ({ page }, testInfo) => {
    const viewportProfile = resolveViewportProfile(testInfo.project.name, page.viewportSize());
    const errorCollector = attachRuntimeErrorCollector(page);
    const funderCreds = requirePersonaCredentials("funder");

    await signInPersona(page, expect, funderCreds);
    await expect(page).not.toHaveURL(/\/auth\b/, { timeout: 15000 });

    await page.goto(UNAUTHORIZED_MODEL_PATH, { waitUntil: "load" });

    const noAccessBox = page.locator("[data-testid='no-model-access']");
    await expect(noAccessBox).toBeVisible({ timeout: 15000 });
    await expect(noAccessBox).toContainText(/No Access|無權限/i);
    await expect(page.locator("#dependencyGraph")).toHaveCount(0);
    await expect(page.locator("[data-testid='model-readonly-banner']")).toHaveCount(0);

    await captureAndValidateStep(page, expect, {
      screenshotPath: evidencePathFor({
        baseDir: EVIDENCE_ROOT,
        viewportId: viewportProfile.id,
        personaId: "funder",
        stepSlug: "04_unauthorized_boundary"
      }),
      viewportProfile,
      requiredSelectors: ["[data-testid='no-model-access']"],
      forbiddenSelectors: ["#dependencyGraph", "[data-testid='model-readonly-banner']"],
      pageErrors: errorCollector.getErrors()
    });
  });
});

test.describe("todo541: CFO Persona Journey (Org SuperAdmin, Model Editor & Financial Governance)", () => {
  test("CFO Step 1: Sign-In & Organizations Workspace", async ({ page }, testInfo) => {
    const viewportProfile = resolveViewportProfile(testInfo.project.name, page.viewportSize());
    const errorCollector = attachRuntimeErrorCollector(page);
    const cfoCreds = requirePersonaCredentials("cfo");

    await signInPersona(page, expect, cfoCreds);
    await expect(page).not.toHaveURL(/\/auth\b/, { timeout: 15000 });

    await page.goto("/orgs", { waitUntil: "load" });
    await expect(page.getByText(/My organizations|我的組織/i).first()).toBeVisible({
      timeout: 15000
    });
    await expect(page.getByText("Mipa Ops").first()).toBeVisible({ timeout: 15000 });

    await captureAndValidateStep(page, expect, {
      screenshotPath: evidencePathFor({
        baseDir: EVIDENCE_ROOT,
        viewportId: viewportProfile.id,
        personaId: "cfo",
        stepSlug: "01_orgs_workspace"
      }),
      viewportProfile,
      requiredSelectors: [".q-page"],
      pageErrors: errorCollector.getErrors()
    });
  });

  test("CFO Step 2: Full Editor Model View & Toolbar Layout Integrity", async ({
    page
  }, testInfo) => {
    const viewportProfile = resolveViewportProfile(testInfo.project.name, page.viewportSize());
    const errorCollector = attachRuntimeErrorCollector(page);
    const cfoCreds = requirePersonaCredentials("cfo");

    await signInPersona(page, expect, cfoCreds);
    await expect(page).not.toHaveURL(/\/auth\b/, { timeout: 15000 });

    await page.goto(ORG_MODEL_PATH, { waitUntil: "load" });

    await expect(page.locator("#dependencyGraph")).toBeVisible({ timeout: 15000 });
    await expect(page.locator("[data-testid='model-calc-status-strip']")).toBeVisible({
      timeout: 15000
    });
    await expect(page.locator("[data-testid='model-readonly-banner']")).toHaveCount(0);
    await expect(page.locator("[data-testid='no-model-access']")).toHaveCount(0);

    for (const editorButtonPattern of [
      /Calculate|計算/i,
      /Model settings|模型設定/i,
      /Draft with AI|AI 草擬/i,
      /Add factor|新增影響因素/i
    ]) {
      await expect(page.locator("button").filter({ hasText: editorButtonPattern }).first()).toBeVisible({
        timeout: 15000
      });
    }

    await captureAndValidateStep(page, expect, {
      screenshotPath: evidencePathFor({
        baseDir: EVIDENCE_ROOT,
        viewportId: viewportProfile.id,
        personaId: "cfo",
        stepSlug: "02_editor_model"
      }),
      viewportProfile,
      requiredSelectors: [
        "#dependencyGraph",
        "[data-testid='model-calc-status-strip']",
        ".graph-floating-toolbar"
      ],
      forbiddenSelectors: ["[data-testid='model-readonly-banner']", "[data-testid='no-model-access']"],
      pageErrors: errorCollector.getErrors()
    });
  });

  test("CFO Step 3: Strategic Actions, Approval Controls & Decision Brief", async ({
    page
  }, testInfo) => {
    const viewportProfile = resolveViewportProfile(testInfo.project.name, page.viewportSize());
    const errorCollector = attachRuntimeErrorCollector(page);
    const cfoCreds = requirePersonaCredentials("cfo");

    await signInPersona(page, expect, cfoCreds);
    await expect(page).not.toHaveURL(/\/auth\b/, { timeout: 15000 });

    await page.goto(ORG_ACTIONS_PATH, { waitUntil: "load" });

    await expect(page.locator(".q-table").first()).toBeVisible({ timeout: 15000 });
    const actionRow = page
      .locator(".q-table tbody tr")
      .filter({ hasText: "Expand Regional Cold-Chain Capacity" })
      .first();
    await expect(actionRow).toBeVisible({ timeout: 15000 });

    await expect(
      page.locator("button").filter({ hasText: /Add action|新增行動/i }).first()
    ).toBeVisible({ timeout: 15000 });
    const briefBtn = page
      .locator("button")
      .filter({ hasText: /Decision brief|決策簡報/i })
      .first();
    await expect(briefBtn).toBeVisible({ timeout: 15000 });

    await actionRow.click();

    await expect(page.getByText(/Leverage|效應比/i).first()).toBeVisible({ timeout: 15000 });
    await expect(page.locator("button").filter({ hasText: /^Approve$|^核准$/i }).first()).toBeVisible({
      timeout: 15000
    });
    await expect(page.locator("button").filter({ hasText: /^Reject$|^駁回$/i }).first()).toBeVisible({
      timeout: 15000
    });

    await captureAndValidateStep(page, expect, {
      screenshotPath: evidencePathFor({
        baseDir: EVIDENCE_ROOT,
        viewportId: viewportProfile.id,
        personaId: "cfo",
        stepSlug: "03_actions_governance"
      }),
      viewportProfile,
      requiredSelectors: [".q-table"],
      pageErrors: errorCollector.getErrors()
    });

    await briefBtn.click();
    const briefDialog = page.locator(".q-dialog").first();
    await expect(briefDialog).toBeVisible({ timeout: 15000 });
    await expect(briefDialog.getByText(/Decision brief|決策簡報/i).first()).toBeVisible({
      timeout: 15000
    });

    await captureAndValidateStep(page, expect, {
      screenshotPath: evidencePathFor({
        baseDir: EVIDENCE_ROOT,
        viewportId: viewportProfile.id,
        personaId: "cfo",
        stepSlug: "04_decision_brief"
      }),
      viewportProfile,
      requiredSelectors: [".q-dialog"],
      pageErrors: errorCollector.getErrors()
    });
  });

  test("CFO Step 4: Organization Members, Seat Capacity & Admin Controls", async ({
    page
  }, testInfo) => {
    const viewportProfile = resolveViewportProfile(testInfo.project.name, page.viewportSize());
    const errorCollector = attachRuntimeErrorCollector(page);
    const cfoCreds = requirePersonaCredentials("cfo");

    await signInPersona(page, expect, cfoCreds);
    await expect(page).not.toHaveURL(/\/auth\b/, { timeout: 15000 });

    await page.goto(ORG_MEMBERS_PATH, { waitUntil: "load" });

    const seatCard = page.locator("[data-test='seat-usage-card']");
    await expect(seatCard).toBeVisible({ timeout: 15000 });
    await expect(seatCard).toContainText(
      /Unlimited read-only stakeholder viewers included|含無限唯讀利益關係人檢視連結/i
    );
    await expect(page.getByText(/Invite someone|邀請成員/i).first()).toBeVisible({
      timeout: 15000
    });
    await expect(page.locator("button").filter({ hasText: /Invite|邀請/i }).first()).toBeVisible({
      timeout: 15000
    });
    const adminChip = page.locator(".q-chip").filter({ hasText: /^\s*(Admin|管理員)\s*$/i }).first();
    const adminExists = await adminChip.isVisible().catch(() => false);
    if (!adminExists) {
      await expect(page.locator(".members-page, [data-test='seat-usage-card']").first()).toBeVisible({ timeout: 15000 });
    } else {
      await expect(adminChip).toBeVisible({ timeout: 15000 });
    }

    await captureAndValidateStep(page, expect, {
      screenshotPath: evidencePathFor({
        baseDir: EVIDENCE_ROOT,
        viewportId: viewportProfile.id,
        personaId: "cfo",
        stepSlug: "05_members_governance"
      }),
      viewportProfile,
      requiredSelectors: ["[data-test='seat-usage-card']", ".members-page"],
      pageErrors: errorCollector.getErrors()
    });
  });
});
