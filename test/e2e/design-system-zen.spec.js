import { test, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import {
  attachRuntimeErrorCollector,
  collectFullScreenDomSnapshot,
  evaluateDomAuditReport,
  requirePersonaCredentials,
  signInPersona
} from "./helpers/personaHarness.js";

const SCREENSHOT_DIR = path.resolve(process.cwd(), "test-results/todo572");

test.beforeAll(() => {
  if (!fs.existsSync(SCREENSHOT_DIR)) {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  }
});

test.describe("todo572: Global Design System, Chromatic SVGs & Dark/Light Theme Fidelity", () => {
  test("verifies unified CSS design tokens, frosted-glass header, and SVG chromatic alignment", async ({
    page
  }) => {
    const errorCollector = attachRuntimeErrorCollector(page);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto("/landing", { waitUntil: "load" });

    const header = page.locator("[data-testid='app-header']");
    await expect(header).toBeVisible({ timeout: 15000 });
    await expect(header).toHaveClass(/le-header-glass/);

    const tokens = await page.evaluate(() => {
      const styles = getComputedStyle(document.documentElement);
      const headerEl = document.querySelector("[data-testid='app-header']");
      const headerStyles = headerEl ? getComputedStyle(headerEl) : null;
      return {
        primary: styles.getPropertyValue("--le-primary").trim(),
        glassBlur: styles.getPropertyValue("--le-glass-blur").trim(),
        radiusSm: styles.getPropertyValue("--le-radius-sm").trim(),
        radiusLg: styles.getPropertyValue("--le-radius-lg").trim(),
        headerBackdrop: headerStyles ? headerStyles.backdropFilter || headerStyles.webkitBackdropFilter : ""
      };
    });

    expect(tokens.primary.toLowerCase()).toBe("#0f766e");
    expect(tokens.glassBlur).toBe("14px");
    expect(tokens.radiusSm).toBe("8px");
    expect(tokens.radiusLg).toBe("12px");
    expect(tokens.headerBackdrop).toContain("blur(");

    // Verify SVG assets served by app match new primary chromatic token and official checkbox-wave geometry
    const svgChecks = await page.evaluate(async () => {
      const paths = [
        "/favicon.svg",
        "/longecho/longecho-mark.svg",
        "/longecho/longecho-mark-inverted.svg",
        "/longecho/mipa-mark-icon.svg",
        "/longecho/longecho-wordmark.svg",
        "/longecho/longecho-lockup-horizontal.svg",
        "/longecho/longecho-lockup-horizontal-inverted.svg",
        "/longecho/longecho-lockup-stacked.svg",
        "/longecho/longecho-wordmark-dark.svg"
      ];
      const results = {};
      for (const p of paths) {
        const res = await fetch(p);
        results[p] = { ok: res.ok, text: await res.text() };
      }
      results.__faviconHref =
        document.querySelector('link[rel="icon"][type="image/svg+xml"]')?.getAttribute("href") || "";
      return results;
    });

    expect(svgChecks.__faviconHref).toBe("/longecho/longecho-mark.svg");

    for (const coastalTealPath of [
      "/favicon.svg",
      "/longecho/longecho-mark.svg",
      "/longecho/longecho-mark-inverted.svg",
      "/longecho/mipa-mark-icon.svg",
      "/longecho/longecho-wordmark.svg",
      "/longecho/longecho-lockup-horizontal.svg",
      "/longecho/longecho-lockup-horizontal-inverted.svg",
      "/longecho/longecho-lockup-stacked.svg"
    ]) {
      expect(svgChecks[coastalTealPath].ok).toBe(true);
      expect(svgChecks[coastalTealPath].text).toContain("#0F766E");
      expect(svgChecks[coastalTealPath].text.toUpperCase()).not.toContain("#1F6F63");
      expect(svgChecks[coastalTealPath].text.toUpperCase()).not.toContain("#4682B4");
      expect(svgChecks[coastalTealPath].text.toUpperCase()).not.toContain("#26A69A");
    }
    for (const waveMarkPath of ["/favicon.svg", "/longecho/longecho-mark.svg"]) {
      const markText = svgChecks[waveMarkPath].text;
      expect(markText).toContain("M114.32 90.21");
      expect(markText).toContain('fill="#F7F8F8"');
      expect(markText).toContain('stroke="#0F766E"');
    }
    expect(svgChecks["/longecho/longecho-lockup-horizontal.svg"].text).toContain(
      'viewBox="0 0 1339.46 410.92"'
    );
    expect(svgChecks["/longecho/longecho-lockup-horizontal.svg"].text).toContain("A20.60 20.60");
    expect(svgChecks["/longecho/longecho-lockup-horizontal-inverted.svg"].text).toContain(
      'fill="#fff"'
    );
    expect(svgChecks["/longecho/longecho-mark-inverted.svg"].text).toContain('fill="#0F766E"');
    expect(svgChecks["/longecho/longecho-mark-inverted.svg"].text).toContain('stroke="#fff"');
    expect(svgChecks["/longecho/mipa-mark-icon.svg"].text).toContain('cx="256" cy="256" r="150"');
    expect(svgChecks["/longecho/longecho-wordmark-dark.svg"].ok).toBe(true);
    expect(svgChecks["/longecho/longecho-wordmark-dark.svg"].text).toContain("#2DD4BF");

    await expect(page.locator("[data-testid='header-brand-lockup-img']")).toBeVisible();
    await expect(page.locator("[data-testid='header-brand-lockup-img']")).toHaveAttribute(
      "src",
      /\/longecho\/longecho-lockup-horizontal\.svg$/
    );
    await expect(page.locator("[data-testid='landing-brand-mark']")).toBeVisible();
    await expect(page.locator("[data-testid='landing-brand-mark']")).toHaveAttribute(
      "src",
      /\/longecho\/longecho-mark\.svg$/
    );

    // Capture Light Desktop snapshot
    const lightShot = path.join(SCREENSHOT_DIR, "design_system_light_desktop.png");
    await page.screenshot({ path: lightShot, fullPage: true });
    expect(fs.statSync(lightShot).size).toBeGreaterThan(0);

    expect(errorCollector.getErrors()).toEqual([]);
  });

  test("toggles dark/light mode across header, landing page, auth card, and reload persistence", async ({
    page
  }) => {
    const errorCollector = attachRuntimeErrorCollector(page);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto("/landing", { waitUntil: "load" });

    const toggleBtn = page.locator("[data-testid='header-theme-toggle-btn']");
    await expect(toggleBtn).toBeVisible({ timeout: 15000 });
    await expect(toggleBtn).toHaveAttribute("aria-pressed", "false");

    // Switch to dark mode
    await toggleBtn.click();
    await expect(toggleBtn).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("body")).toHaveClass(/body--dark/);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(page.locator("[data-testid='header-brand-lockup-img']")).toHaveAttribute(
      "src",
      /\/longecho\/longecho-lockup-horizontal-inverted\.svg$/
    );
    await expect(page.locator("[data-testid='landing-brand-mark']")).toHaveAttribute(
      "src",
      /\/longecho\/longecho-mark-inverted\.svg$/
    );

    const darkCheck = await page.evaluate(() => {
      const styles = getComputedStyle(document.body);
      const rootStyles = getComputedStyle(document.documentElement);
      return {
        primary: rootStyles.getPropertyValue("--le-primary").trim(),
        bg: styles.backgroundColor,
        color: styles.color
      };
    });
    expect(darkCheck.primary.toLowerCase()).toBe("#2dd4bf");
    expect(darkCheck.bg).not.toBe(darkCheck.color);

    // Reload and verify persistence
    await page.reload({ waitUntil: "load" });
    await expect(page.locator("[data-testid='landing-hero']")).toBeVisible({ timeout: 15000 });
    await expect(page.locator("body")).toHaveClass(/body--dark/);
    await expect(page.locator("[data-testid='header-theme-toggle-btn']")).toHaveAttribute(
      "aria-pressed",
      "true"
    );

    const darkDesktopAudit = evaluateDomAuditReport(
      await collectFullScreenDomSnapshot(page, {
        requiredSelectors: [
          "[data-testid='app-header']",
          "[data-testid='header-theme-toggle-btn']",
          "[data-testid='landing-hero']",
          "[data-testid='landing-footer']"
        ],
        pageErrors: errorCollector.getErrors()
      }),
      { maxOverflowPx: 2 }
    );
    expect(darkDesktopAudit.violations).toEqual([]);

    const darkDesktopShot = path.join(SCREENSHOT_DIR, "design_system_dark_desktop.png");
    await page.screenshot({ path: darkDesktopShot, fullPage: true });
    expect(fs.statSync(darkDesktopShot).size).toBeGreaterThan(0);

    // Mobile 390px dark mode snapshot & audit
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload({ waitUntil: "load" });
    await expect(page.locator("[data-testid='landing-hero']")).toBeVisible({ timeout: 15000 });
    await expect(page.locator("[data-testid='landing-footer']")).toBeVisible({ timeout: 15000 });
    await expect(page.locator("body")).toHaveClass(/body--dark/);
    const darkMobileAudit = evaluateDomAuditReport(
      await collectFullScreenDomSnapshot(page, {
        requiredSelectors: [
          "[data-testid='app-header']",
          "[data-testid='header-theme-toggle-btn']",
          "[data-testid='landing-hero']"
        ],
        pageErrors: errorCollector.getErrors()
      }),
      { maxOverflowPx: 2 }
    );
    expect(darkMobileAudit.violations).toEqual([]);

    const darkMobileShot = path.join(SCREENSHOT_DIR, "design_system_dark_mobile.png");
    await page.screenshot({ path: darkMobileShot, fullPage: true });
    expect(fs.statSync(darkMobileShot).size).toBeGreaterThan(0);

    // Check /auth page cards, banners, and inputs in dark mode
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto("/auth", { waitUntil: "load" });
    await expect(page.locator(".q-card").first()).toBeVisible({ timeout: 15000 });
    const authBannerBg = await page
      .locator(".q-banner.bg-blue-1")
      .first()
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(authBannerBg).not.toBe("rgb(227, 242, 253)");
    const darkAuthShot = path.join(SCREENSHOT_DIR, "design_system_auth_dark.png");
    await page.screenshot({ path: darkAuthShot, fullPage: true });
    expect(fs.statSync(darkAuthShot).size).toBeGreaterThan(0);

    // Toggle back to light mode
    await page.locator("[data-testid='header-theme-toggle-btn']").click();
    await expect(page.locator("body")).not.toHaveClass(/body--dark/);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await expect(page.locator("[data-testid='header-brand-lockup-img']")).toHaveAttribute(
      "src",
      /\/longecho\/longecho-lockup-horizontal\.svg$/
    );
    expect(errorCollector.getErrors()).toEqual([]);
  });

  test("todo600: verifies restored wave box lockup, unified wordmark, and Slate Indigo / Coastal Teal /orgs cards with optical screenshot", async ({
    page
  }) => {
    const errorCollector = attachRuntimeErrorCollector(page);
    const cfoCreds = requirePersonaCredentials("cfo");

    await page.setViewportSize({ width: 1440, height: 1000 });
    await signInPersona(page, expect, cfoCreds);
    await page.goto("/orgs", { waitUntil: "load" });

    await expect(page.locator("[data-testid='orgs-page']")).toBeVisible({ timeout: 15000 });
    const cardHeader = page.locator("[data-testid='org-card-header']").first();
    await expect(cardHeader).toBeVisible({ timeout: 15000 });
    await expect(cardHeader).toContainText("Mipa Ops");

    await expect(page.locator("[data-testid='header-brand-lockup-img']")).toBeVisible();
    await expect(page.locator("[data-testid='header-brand-lockup-img']")).toHaveAttribute(
      "src",
      /\/longecho\/longecho-lockup-horizontal\.svg$/
    );

    const visualAudit = await page.evaluate(() => {
      const favicon = document.querySelector('link[rel="icon"][type="image/svg+xml"]');
      const lockupImg = document.querySelector("[data-testid='header-brand-lockup-img']");
      const headerEl = document.querySelector("[data-testid='org-card-header']");
      const cardEl = document.querySelector("[data-testid='org-card']");
      const headerStyle = headerEl ? window.getComputedStyle(headerEl) : null;
      const cardStyle = cardEl ? window.getComputedStyle(cardEl) : null;
      return {
        faviconHref: favicon ? favicon.getAttribute("href") : null,
        lockupNaturalWidth: lockupImg ? lockupImg.naturalWidth : 0,
        hasBgPrimary: headerEl ? headerEl.classList.contains("bg-primary") : true,
        headerBgImage: headerStyle ? headerStyle.backgroundImage : "",
        headerBackgroundColor: headerStyle ? headerStyle.backgroundColor : "",
        cardBorderTopColor: cardStyle ? cardStyle.borderTopColor : ""
      };
    });

    expect(visualAudit.faviconHref).toBe("/longecho/longecho-mark.svg");
    expect(visualAudit.lockupNaturalWidth).toBeGreaterThan(0);
    expect(visualAudit.hasBgPrimary).toBe(false);
    // Light card header: no dark filled block, the accent moved to the card's top border.
    expect(visualAudit.headerBgImage).toBe("none");
    expect(visualAudit.headerBackgroundColor).toBe("rgb(255, 255, 255)");
    expect(visualAudit.cardBorderTopColor).toBe("rgb(15, 118, 110)");

    const orgsDomAudit = evaluateDomAuditReport(
      await collectFullScreenDomSnapshot(page, {
        requiredSelectors: [
          "[data-testid='app-header']",
          "[data-testid='header-brand-lockup-img']",
          "[data-testid='orgs-page']",
          "[data-testid='org-card-header']"
        ],
        pageErrors: errorCollector.getErrors()
      }),
      { maxOverflowPx: 2 }
    );
    expect(orgsDomAudit.violations).toEqual([]);

    const verifiedShotPath = path.resolve(process.cwd(), "test-results/orgs-visual-verified.png");
    fs.mkdirSync(path.dirname(verifiedShotPath), { recursive: true });
    await page.screenshot({ path: verifiedShotPath, fullPage: true });
    expect(fs.existsSync(verifiedShotPath)).toBe(true);
    expect(fs.statSync(verifiedShotPath).size).toBeGreaterThan(0);
    expect(errorCollector.getErrors()).toEqual([]);
  });
});
