import { test, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import {
  attachRuntimeErrorCollector,
  collectFullScreenDomSnapshot,
  evaluateDomAuditReport
} from "./helpers/personaHarness.js";

const SCREENSHOT_DIR = path.resolve(process.cwd(), "test-results/todo570");

const RESPONSIVE_VIEWPORTS = [
  { id: "mobile-390", width: 390, height: 844 },
  { id: "tablet-768", width: 768, height: 1024 },
  { id: "desktop-1440", width: 1440, height: 1000 }
];

test.beforeAll(() => {
  if (!fs.existsSync(SCREENSHOT_DIR)) {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  }
});

test.describe("todo570: Warm Zen Landing Page Aesthetic, Responsive & Multilingual E2E", () => {
  for (const vp of RESPONSIVE_VIEWPORTS) {
    test(`renders cleanly with zero horizontal overflow at ${vp.width}x${vp.height} (${vp.id})`, async ({
      page
    }) => {
      const errorCollector = attachRuntimeErrorCollector(page);
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto("/landing", { waitUntil: "load" });

      await expect(page.locator("[data-testid='landing-hero']")).toBeVisible({ timeout: 15000 });
      await expect(page.locator(".landing-wordmark")).toBeVisible({ timeout: 15000 });
      await expect(page.locator("[data-testid='landing-hero-badge']")).toBeVisible({
        timeout: 15000
      });
      await expect(page.locator("[data-testid='landing-primary-cta']")).toBeVisible({
        timeout: 15000
      });
      await expect(page.locator("[data-testid='landing-demo-link']")).toBeVisible({
        timeout: 15000
      });

      const heroSimulator = page.locator(
        "[data-testid='landing-hero'] [data-testid='leverage-playground']"
      );
      await expect(heroSimulator).toBeVisible({ timeout: 15000 });
      await expect(page.locator("[data-testid='landing-proof-section']")).toBeVisible({
        timeout: 15000
      });
      await expect(page.locator("[data-testid='landing-footer']")).toBeVisible({
        timeout: 15000
      });

      if (vp.id === "desktop-1440") {
        const simulatorBox = await heroSimulator.boundingBox();
        expect(simulatorBox).not.toBeNull();
        expect(simulatorBox.y).toBeLessThan(1000);
      }

      const snapshot = await collectFullScreenDomSnapshot(page, {
        requiredSelectors: [
          "[data-testid='landing-hero-badge']",
          "[data-testid='landing-primary-cta']",
          "[data-testid='landing-hero'] [data-testid='leverage-playground']",
          "[data-testid='landing-proof-section']",
          "[data-testid='landing-footer']"
        ],
        pageErrors: errorCollector.getErrors()
      });

      const audit = evaluateDomAuditReport(snapshot, { maxOverflowPx: 2 });
      expect(audit.violations, `DOM audit violations for ${vp.id}`).toEqual([]);

      const shotPath = path.join(SCREENSHOT_DIR, `landing_${vp.id}.png`);
      await page.screenshot({ path: shotPath, fullPage: true });
      expect(fs.existsSync(shotPath)).toBe(true);
      expect(fs.statSync(shotPath).size).toBeGreaterThan(0);
    });
  }

  test("supports interactive 30-second hero simulator scenario switching, slider updates, and reset", async ({
    page
  }) => {
    const errorCollector = attachRuntimeErrorCollector(page);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto("/landing", { waitUntil: "load" });

    const heroPlayground = page.locator(
      "[data-testid='landing-hero'] [data-testid='leverage-playground']"
    );
    await expect(heroPlayground).toBeVisible({ timeout: 15000 });

    // Switch scenario to Hiring vs. Runway
    await heroPlayground.locator("[data-testid='playground-scenario-hiring-vs-runway']").click();
    const teamFactor = heroPlayground.locator("[data-testid='playground-factor-teamSize']");
    await expect(teamFactor).toContainText("11");

    const levABefore = await heroPlayground
      .locator("[data-testid='playground-leverage-a']")
      .innerText();
    const runwayBurnBefore = await heroPlayground
      .locator("[data-testid='playground-factor-runwayBurn']")
      .innerText();

    // Drag/adjust newHires slider via accessible keyboard interaction -> updates team size & runway burn
    const hiresSlider = heroPlayground.locator("[data-testid='playground-slider-newHires']");
    await hiresSlider.focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");

    await expect(heroPlayground.locator("[data-testid='playground-value-newHires']")).toHaveText(
      "5"
    );
    await expect(teamFactor).toContainText("13");
    await expect(
      heroPlayground.locator("[data-testid='playground-factor-runwayBurn']")
    ).not.toHaveText(runwayBurnBefore);

    // Adjust rampMonths slider -> changes net benefit & action leverage
    const rampSlider = heroPlayground.locator("[data-testid='playground-slider-rampMonths']");
    await rampSlider.focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await expect(heroPlayground.locator("[data-testid='playground-value-rampMonths']")).toHaveText(
      "6 mo"
    );
    await expect(heroPlayground.locator("[data-testid='playground-leverage-a']")).not.toHaveText(
      levABefore
    );

    // Reset back to defaults
    await heroPlayground.locator("[data-testid='playground-reset-btn']").click();
    await expect(heroPlayground.locator("[data-testid='playground-value-newHires']")).toHaveText(
      "3"
    );
    await expect(heroPlayground.locator("[data-testid='playground-value-rampMonths']")).toHaveText(
      "4 mo"
    );
    await expect(teamFactor).toContainText("11");
    expect(errorCollector.getErrors()).toEqual([]);
  });

  test("renders native zh-TW landing copy and preserves clean mobile + desktop layout", async ({
    page
  }) => {
    const errorCollector = attachRuntimeErrorCollector(page);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto("/landing", { waitUntil: "load" });

    // Open language selector in header and pick 繁體中文
    const langSelect = page.locator("header .q-select").first();
    await expect(langSelect).toBeVisible({ timeout: 15000 });
    await langSelect.click();

    const zhOption = page.locator(".q-menu .q-item").filter({ hasText: "繁體中文" }).first();
    await expect(zhOption).toBeVisible({ timeout: 10000 });
    await zhOption.click();

    await expect(page.locator("h1.hero-title")).toContainText(
      "在投入資源之前，先看見每個選擇真正會改變什麼"
    );
    await expect(page.locator("[data-testid='landing-primary-cta']")).toContainText("免費開始使用");
    await expect(page.locator("[data-testid='leverage-playground']")).toContainText("效應比");

    // Audit Desktop zh-TW
    const desktopAudit = evaluateDomAuditReport(
      await collectFullScreenDomSnapshot(page, {
        requiredSelectors: [
          "[data-testid='landing-hero-badge']",
          "[data-testid='leverage-playground']",
          "[data-testid='landing-footer']"
        ],
        pageErrors: errorCollector.getErrors()
      }),
      { maxOverflowPx: 2 }
    );
    expect(desktopAudit.violations).toEqual([]);

    // Resize to Mobile 390px and audit zh-TW mobile layout
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileAudit = evaluateDomAuditReport(
      await collectFullScreenDomSnapshot(page, {
        requiredSelectors: [
          "[data-testid='landing-hero-badge']",
          "[data-testid='leverage-playground']",
          "[data-testid='landing-footer']"
        ],
        pageErrors: errorCollector.getErrors()
      }),
      { maxOverflowPx: 2 }
    );
    expect(mobileAudit.violations).toEqual([]);
  });
});
