import { test, expect } from "@playwright/test";
import path from "node:path";
import {
  attachRuntimeErrorCollector,
  captureAndValidateStep,
  evidencePathFor,
  resolveViewportProfile
} from "./helpers/personaHarness.js";
import {
  EMULATOR_DEFAULTS,
  LAUNCH_FUNNEL_E2E_STAGES,
  buildInviteRegistrationPath,
  completeEmulatorEmailVerification,
  evaluateLaunchFunnelStages,
  installLocalCallableBridge,
  isFunctionsEmulatorReachable,
  resolveLaunchSmokeTargetConfig,
  seedEmulatorInvitation,
  verifyActionRankingOrder
} from "./helpers/launchFunnelSmokeHarness.js";

const SMOKE_EVIDENCE_ROOT = path.resolve(process.cwd(), "test-results/todo586");

async function recordStage(stageResults, stageName, fn) {
  const startedAt = Date.now();
  try {
    const details = await fn();
    stageResults.push({
      stage: stageName,
      status: "passed",
      durationMs: Math.max(0, Date.now() - startedAt),
      details: details || {}
    });
    return details;
  } catch (err) {
    stageResults.push({
      stage: stageName,
      status: "failed",
      durationMs: Math.max(0, Date.now() - startedAt),
      error: err instanceof Error ? err.message : String(err)
    });
    throw err;
  }
}

async function setupEmulatorBridgeIfNeeded(page, config) {
  if (config.mode !== "emulator") return false;
  const functionsUp = await isFunctionsEmulatorReachable({
    functionsOrigin: EMULATOR_DEFAULTS.functionsOrigin
  });
  if (!functionsUp) {
    await installLocalCallableBridge(page, {
      firestoreOrigin: EMULATOR_DEFAULTS.firestoreOrigin,
      functionsOrigin: EMULATOR_DEFAULTS.functionsOrigin,
      projectId: EMULATOR_DEFAULTS.projectId
    });
    return true;
  }
  return false;
}

test.describe("todo586 / C-5 (MIPA-5): End-to-End Cold Launch Funnel Smoke Test", () => {
  test("Negative Control: Uninvited cold visitor is blocked at registration gate", async ({
    page
  }, testInfo) => {
    const baseURL = testInfo.project.use.baseURL;
    const config = resolveLaunchSmokeTargetConfig({ baseUrl: baseURL });
    const errorCollector = attachRuntimeErrorCollector(page);

    await setupEmulatorBridgeIfNeeded(page, config);

    await page.goto("/landing", { waitUntil: "load" });
    await expect(page).toHaveTitle(/longecho/i);

    const primaryCta = page.locator("[data-testid='landing-primary-cta']").first();
    await expect(primaryCta).toBeVisible({ timeout: 15000 });
    await primaryCta.click();

    await page.waitForURL(/\/auth\?tab=register/, { timeout: 15000 });

    const emailInput = page.locator("input[type=email]").first();
    const passwordInput = page.locator("input[type=password]").first();
    await expect(emailInput).toBeVisible({ timeout: 15000 });
    await expect(passwordInput).toBeVisible({ timeout: 15000 });

    await emailInput.fill(config.uninvitedEmail);
    await passwordInput.fill(config.password);

    const submitBtn = page
      .locator("button[type=submit], button")
      .filter({ hasText: /Create account|建立帳號/i })
      .first();
    await submitBtn.click();

    const denialFeedback = page.locator(".q-notification").first();
    await expect(denialFeedback).toBeVisible({ timeout: 15000 });
    await expect(denialFeedback).toContainText(/not open yet|尚未全面開放/i);
    await expect(page).toHaveURL(/\/auth\b/);
    expect(errorCollector.getErrors()).toEqual([]);
  });

  test("Full 5-Stage Launch Funnel: Cold Landing -> Invite Acceptance -> Organization Creation -> Model View -> Action Ranking", async ({
    page
  }, testInfo) => {
    test.setTimeout(90000);

    const baseURL = testInfo.project.use.baseURL;
    const config = resolveLaunchSmokeTargetConfig({ baseUrl: baseURL });
    const viewportProfile = resolveViewportProfile(testInfo.project.name, page.viewportSize());
    const errorCollector = attachRuntimeErrorCollector(page);
    const stageResults = [];

    if (config.mode === "emulator") {
      await seedEmulatorInvitation({
        firestoreOrigin: EMULATOR_DEFAULTS.firestoreOrigin,
        projectId: EMULATOR_DEFAULTS.projectId,
        orgId: config.orgId,
        orgName: config.orgName,
        invitationId: config.invitationId,
        email: config.email,
        role: "editor",
        invitedBy: "smoke-admin",
        invitedByName: config.invitedByEmail,
        inviteTokenHash: config.inviteTokenHash
      });
      await setupEmulatorBridgeIfNeeded(page, config);
    }

    // -------------------------------------------------------------
    // Stage 1: Cold Landing
    // -------------------------------------------------------------
    await recordStage(stageResults, "cold_landing", async () => {
      await page.goto("/landing", { waitUntil: "load" });
      await expect(page).toHaveTitle(/longecho/i);

      const primaryCta = page.locator("[data-testid='landing-primary-cta']").first();
      await expect(primaryCta).toBeVisible({ timeout: 15000 });
      await expect(page.locator("[data-testid='leverage-playground']").first()).toBeVisible({
        timeout: 15000
      });
      await expect(page.locator("[data-testid='landing-demo-link']").first()).toBeVisible({
        timeout: 15000
      });

      await captureAndValidateStep(page, expect, {
        screenshotPath: evidencePathFor({
          baseDir: SMOKE_EVIDENCE_ROOT,
          viewportId: viewportProfile.id,
          personaId: "smoke",
          stepSlug: "01_cold_landing"
        }),
        viewportProfile,
        requiredSelectors: [
          "[data-testid='landing-primary-cta']",
          "[data-testid='leverage-playground']",
          "[data-testid='landing-demo-link']"
        ],
        pageErrors: errorCollector.getErrors()
      });

      await primaryCta.click();
      await page.waitForURL(/\/auth\?tab=register/, { timeout: 15000 });
      await expect(page.locator("input[type=email]").first()).toBeVisible({ timeout: 15000 });
      return { url: page.url() };
    });

    // -------------------------------------------------------------
    // Stage 2: Invite Acceptance
    // -------------------------------------------------------------
    await recordStage(stageResults, "invite_acceptance", async () => {
      const invitePath = buildInviteRegistrationPath({
        email: config.email,
        orgId: config.orgId,
        invitationId: config.invitationId,
        inviteToken: config.inviteToken
      });
      await page.goto(invitePath, { waitUntil: "load" });

      const emailInput = page.locator("input[type=email]").first();
      const passwordInput = page.locator("input[type=password]").first();
      await expect(emailInput).toBeVisible({ timeout: 15000 });
      await expect(emailInput).toHaveValue(config.email);
      await expect(passwordInput).toBeVisible({ timeout: 15000 });

      await passwordInput.fill(config.password);
      const createBtn = page
        .locator("button[type=submit], button")
        .filter({ hasText: /Create account|建立帳號/i })
        .first();
      await createBtn.click();

      await expect(page).not.toHaveURL(/\/auth\b/, { timeout: 20000 });
      await page.waitForURL(/\/orgs\b/, { timeout: 20000 });

      const acceptBtn = page.locator("button").filter({ hasText: /^Accept$|^接受$/i }).first();
      await expect(acceptBtn).toBeVisible({ timeout: 20000 });

      if (config.mode === "emulator") {
        await expect
          .poll(
            async () => {
              try {
                const verified = await completeEmulatorEmailVerification({
                  authOrigin: EMULATOR_DEFAULTS.authOrigin,
                  projectId: EMULATOR_DEFAULTS.projectId,
                  email: config.email
                });
                return verified.verified;
              } catch {
                return false;
              }
            },
            { timeout: 15000, intervals: [300, 600, 1000] }
          )
          .toBe(true);

        const refreshVerifiedBtn = page
          .locator("button")
          .filter({ hasText: /I have verified my email|我已完成驗證/i })
          .first();
        await expect(refreshVerifiedBtn).toBeVisible({ timeout: 10000 });
        await refreshVerifiedBtn.click();
      }

      await expect(acceptBtn).toBeEnabled({ timeout: 15000 });
      await acceptBtn.click();

      await expect(page.locator("button").filter({ hasText: /^Accept$|^接受$/i })).toHaveCount(0, {
        timeout: 20000
      });
      if (config.orgName) {
        await expect(page.getByText(config.orgName).first()).toBeVisible({ timeout: 15000 });
      }

      await captureAndValidateStep(page, expect, {
        screenshotPath: evidencePathFor({
          baseDir: SMOKE_EVIDENCE_ROOT,
          viewportId: viewportProfile.id,
          personaId: "smoke",
          stepSlug: "02_invite_accepted"
        }),
        viewportProfile,
        requiredSelectors: [".q-page"],
        pageErrors: errorCollector.getErrors()
      });

      return { orgId: config.orgId };
    });

    // -------------------------------------------------------------
    // Stage 3: Organization Creation
    // -------------------------------------------------------------
    const createdOrg = await recordStage(stageResults, "organization_creation", async () => {
      const sampleOrgBtn = page
        .locator("button")
        .filter({ hasText: /Explore a sample organization|探索範例組織/i })
        .first();
      await expect(sampleOrgBtn).toBeVisible({ timeout: 15000 });
      await sampleOrgBtn.click();

      await page.waitForURL(/\/org\/[^/]+\/model\/[^/]+\/[^/]+/, { timeout: 30000 });
      const currentPath = new URL(page.url()).pathname;
      const match = currentPath.match(/^\/org\/([^/]+)\/model\/([^/]+)\/([^/]+)/);
      expect(match, `Unexpected model URL after org creation: ${currentPath}`).not.toBeNull();

      const [, newOrgSlug, newOrgId, newModelId] = match;
      expect(newOrgId.length).toBeGreaterThan(0);
      expect(newOrgId).not.toBe(config.orgId);

      return { newOrgSlug, newOrgId, newModelId };
    });

    // -------------------------------------------------------------
    // Stage 4: Model View
    // -------------------------------------------------------------
    await recordStage(stageResults, "model_view", async () => {
      await expect(page.locator("svg#dependencyGraph")).toBeVisible({ timeout: 20000 });
      await expect(page.locator(".graph-floating-toolbar").first()).toBeVisible({ timeout: 20000 });
      await expect(page.locator("[data-testid='no-model-access']")).toHaveCount(0);
      await expect(page.locator("[data-testid='model-readonly-banner']")).toHaveCount(0);

      for (const editorBtnPattern of [/Calculate|計算/i, /Add factor|新增影響因素/i]) {
        await expect(page.locator("button").filter({ hasText: editorBtnPattern }).first()).toBeVisible({
          timeout: 15000
        });
      }

      await captureAndValidateStep(page, expect, {
        screenshotPath: evidencePathFor({
          baseDir: SMOKE_EVIDENCE_ROOT,
          viewportId: viewportProfile.id,
          personaId: "smoke",
          stepSlug: "03_model_view"
        }),
        viewportProfile,
        requiredSelectors: ["svg#dependencyGraph", ".graph-floating-toolbar"],
        forbiddenSelectors: ["[data-testid='no-model-access']", "[data-testid='model-readonly-banner']"],
        pageErrors: errorCollector.getErrors()
      });

      return { modelId: createdOrg.newModelId };
    });

    // -------------------------------------------------------------
    // Stage 5: Action Ranking
    // -------------------------------------------------------------
    await recordStage(stageResults, "action_ranking", async () => {
      const actionsPath = `/org/${createdOrg.newOrgSlug}/ideate/actions/${createdOrg.newOrgId}`;
      await page.goto(actionsPath, { waitUntil: "load" });

      const table = page.locator(".q-table").first();
      await expect(table).toBeVisible({ timeout: 20000 });

      await expect
        .poll(async () => page.locator(".q-table tbody tr").count(), {
          timeout: 20000,
          intervals: [250, 500, 1000]
        })
        .toBeGreaterThanOrEqual(3);

      const extracted = await page.evaluate(() => {
        const tableEl = document.querySelector(".q-table");
        if (!tableEl) return { headers: [], rows: [] };
        const headers = Array.from(tableEl.querySelectorAll("thead th")).map((th) =>
          (th.innerText || "").trim()
        );
        const leverageIdx = headers.findIndex((h) => /Leverage|效應比/i.test(h));
        const titleIdx = headers.findIndex((h) => /Title|標題/i.test(h));

        const rows = Array.from(tableEl.querySelectorAll("tbody tr")).map((tr) => {
          const cells = Array.from(tr.querySelectorAll("td"));
          const titleCell = titleIdx >= 0 ? cells[titleIdx] : cells[3];
          const leverageCell = leverageIdx >= 0 ? cells[leverageIdx] : cells[0];
          const titleSpan = titleCell?.querySelector(".text-weight-medium");
          const leverageSpan =
            leverageCell?.querySelector("[data-testid='action-leverage-value']") ||
            Array.from(leverageCell?.querySelectorAll("span") || [])
              .filter((el) => !el.closest("button"))
              .pop();
          return {
            title: (titleSpan ? titleSpan.innerText : titleCell?.innerText || "").trim(),
            leverageText: (leverageSpan ? leverageSpan.innerText : leverageCell?.innerText || "").trim()
          };
        });
        return { headers, rows };
      });

      const rankingCheck = verifyActionRankingOrder(extracted.rows, { minRows: 3 });
      expect(rankingCheck.violations, "Action ranking order violations").toEqual([]);
      expect(rankingCheck.ok).toBe(true);

      await page.locator(".q-table tbody tr").first().click();
      await expect(page.getByText(/Leverage|效應比/i).first()).toBeVisible({ timeout: 15000 });

      await captureAndValidateStep(page, expect, {
        screenshotPath: evidencePathFor({
          baseDir: SMOKE_EVIDENCE_ROOT,
          viewportId: viewportProfile.id,
          personaId: "smoke",
          stepSlug: "04_action_ranking"
        }),
        viewportProfile,
        requiredSelectors: [".q-table"],
        pageErrors: errorCollector.getErrors()
      });

      return { rankedActions: rankingCheck.parsed };
    });

    const summary = evaluateLaunchFunnelStages(stageResults);
    expect(summary.ok).toBe(true);
    expect(summary.completedStages).toEqual([...LAUNCH_FUNNEL_E2E_STAGES]);
    expect(errorCollector.getErrors()).toEqual([]);

    if (config.mode === "production" && config.cleanup) {
      await page.goto("/orgs", { waitUntil: "load" });
      const deleteButtons = page.locator("button[aria-label*='Delete organization'], button[aria-label*='刪除組織']");
      if ((await deleteButtons.count()) > 0) {
        await deleteButtons.last().click();
        const confirmBtn = page.locator(".q-dialog button").filter({ hasText: /^OK$|^確定$|^Delete$/i }).last();
        if (await confirmBtn.isVisible().catch(() => false)) {
          await confirmBtn.click();
        }
      }
    }
  });
});
