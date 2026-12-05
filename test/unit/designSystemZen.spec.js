import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { mount } from "@vue/test-utils";
import * as All from "quasar";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import messages from "@/i18n";
import Layout from "@/layouts/Layout.vue";
import PageLanding from "@/pages/PageLanding.vue";
import OrgCard from "@/components/Orgs/OrgCard.vue";
import { useAuthStore } from "@/store/store-auth";
import { useUsersStore } from "@/store/store-users";
import { useOrgsStore } from "@/store/store-orgs";
import { useModelStore } from "@/store/store-model";
import { useActionsStore } from "@/store/store-actions";
import { useAdHocDocsStore } from "@/store/store-adHocDocs";
import { useChatsStore } from "@/store/store-chats";
import { initFeatureFlags, resetFeatureFlags } from "@/utils/featureFlags";
import {
  THEME_STORAGE_KEY,
  THEME_SCHEMA_VERSION,
  normalizeThemeMode,
  readStoredTheme,
  persistTheme,
  applyTheme,
  initStoredTheme,
  toggleThemeMode
} from "@/utils/themeManager";

const { Quasar } = All;
const components = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

function relativeLuminance(hex) {
  const clean = hex.replace("#", "");
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const toLinear = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(hexA, hexB) {
  const lA = relativeLuminance(hexA);
  const lB = relativeLuminance(hexB);
  const lighter = Math.max(lA, lB);
  const darker = Math.min(lA, lB);
  return (lighter + 0.05) / (darker + 0.05);
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v))
  };
}

function mountLayoutForThemeTest({ dark = false } = {}) {
  const store = createPinia();
  setActivePinia(store);
  useAuthStore(store).$patch({ loggedIn: false });
  useOrgsStore(store).$patch({ currentOrg: null, orgs: [] });
  useAdHocDocsStore(store).$patch({ appSummary: {}, exchangeRates: {} });
  useChatsStore(store).$patch({ unreadChats: [] });
  Object.assign(useUsersStore(store), {
    bindCurrentUser: () => Promise.resolve(),
    unbindCurrentUser: () => {},
    bindCurrentOrgUsers: () => Promise.resolve()
  });
  Object.assign(useOrgsStore(store), {
    bindCurrentOrg: () => Promise.resolve(),
    unbindCurrentOrg: () => {}
  });
  Object.assign(useModelStore(store), { unbindCurrentModel: () => {}, unbindNodes: () => {} });
  Object.assign(useActionsStore(store), { unbindMatchingActions: () => {} });
  Object.assign(useAdHocDocsStore(store), {
    bindAppSummary: () => Promise.resolve(),
    bindExchangeRates: () => Promise.resolve(),
    unbindAppSummary: () => {},
    unbindExchangeRates: () => {}
  });
  Object.assign(useChatsStore(store), { bindUnreadChats: () => Promise.resolve() });

  const darkMock = {
    isActive: dark,
    set: vi.fn((val) => {
      darkMock.isActive = Boolean(val);
    })
  };

  return {
    darkMock,
    wrapper: mount(Layout, {
      global: {
        plugins: [
          [Quasar, { components }],
          store,
          createI18n({ legacy: true, locale: "en-us", messages })
        ],
        mocks: {
          $q: {
            screen: { gt: { xs: true, sm: true, md: true }, lt: { md: false, sm: false } },
            dark: darkMock,
            cookies: { has: () => false, get: () => null, set: () => {} },
            lang: { getLocale: () => "en-US", set: () => {} }
          },
          $route: { path: "/landing", params: {} }
        },
        stubs: {
          "router-link": { template: "<a><slot /></a>" },
          "router-view": { template: "<div><slot /></div>" },
          "unread-messages": true,
          "glossary-drawer": true
        }
      }
    })
  };
}

describe("todo572: Global Design System Overhaul & Logo Chromatic Polish", () => {
  const rootDir = process.cwd();

  afterEach(() => {
    resetFeatureFlags();
    document.body.classList.remove("body--dark", "body--light");
    delete document.documentElement.dataset.theme;
    window.localStorage.removeItem(THEME_STORAGE_KEY);
  });

  it("upgrades quasar.variables.scss to Coastal Slate / Deep Teal tokens without legacy #4682b4 or #26a69a", () => {
    const varsScss = fs.readFileSync(path.join(rootDir, "src/css/quasar.variables.scss"), "utf8");
    expect(varsScss).toContain("$primary   : #0F766E;");
    expect(varsScss).toContain("$secondary : #0F172A;");
    expect(varsScss).toContain("$accent    : #14B8A6;");
    expect(varsScss).toContain("$dark      : #0F172A;");
    expect(varsScss).toContain("$dark-page : #0B1219;");
    expect(varsScss.toLowerCase()).not.toContain("#4682b4");
    expect(varsScss.toLowerCase()).not.toContain("#26a69a");
    expect(varsScss.toLowerCase()).not.toContain("#1f6f63");

    const pwaManifest = JSON.parse(
      fs.readFileSync(path.join(rootDir, "src-pwa/manifest.json"), "utf8")
    );
    expect(pwaManifest.theme_color).toBe("#0F766E");
  });

  it("overhauls app.scss with unified design tokens, glassmorphism, dark mode layer, and tactile surfaces", () => {
    const appScss = fs.readFileSync(path.join(rootDir, "src/css/app.scss"), "utf8");
    const requiredTokens = [
      "--le-primary: #0f766e;",
      "--le-secondary: #0f172a;",
      "--le-accent: #14b8a6;",
      "--le-primary: #2dd4bf;",
      "--le-bg-canvas:",
      "--le-surface:",
      "--le-glass-bg:",
      "--le-glass-blur:",
      "--le-shadow-sm:",
      "--le-shadow-md:",
      "--le-shadow-lg:",
      "--le-radius-sm: 8px;",
      "--le-radius-lg: 12px;",
      "body.body--dark",
      ".bg-blue-1",
      ".text-primary",
      ".q-dialog__backdrop",
      ".q-menu",
      ".q-btn",
      ".q-table",
      ":focus-visible",
      "prefers-reduced-motion: reduce"
    ];
    for (const token of requiredTokens) {
      expect(appScss).toContain(token);
    }
    expect(appScss.toLowerCase()).not.toContain("#4682b4");
    expect(appScss.toLowerCase()).not.toContain("#26a69a");
    expect(appScss.toLowerCase()).not.toContain("#1f6f63");
    expect(appScss).not.toContain("70, 130, 180");
  });

  it("aligns all public/longecho/*.svg, favicon.svg, and favicon.ico with official package geometry and #0F766E", () => {
    const longechoDir = path.join(rootDir, "public/longecho");
    const allLongechoSvgs = fs
      .readdirSync(longechoDir)
      .filter((name) => name.endsWith(".svg"))
      .map((name) => `public/longecho/${name}`);

    expect(allLongechoSvgs).toContain("public/longecho/longecho-mark.svg");
    expect(allLongechoSvgs).toContain("public/longecho/longecho-mark-inverted.svg");
    expect(allLongechoSvgs).toContain("public/longecho/longecho-lockup-horizontal.svg");
    expect(allLongechoSvgs).toContain("public/longecho/longecho-lockup-horizontal-inverted.svg");
    expect(allLongechoSvgs).toContain("public/longecho/longecho-lockup-stacked.svg");
    expect(fs.existsSync(path.join(rootDir, "public/favicon.ico"))).toBe(true);
    expect(fs.statSync(path.join(rootDir, "public/favicon.ico")).size).toBeGreaterThan(100);

    for (const relPath of [...allLongechoSvgs, "public/favicon.svg"]) {
      const svg = fs.readFileSync(path.join(rootDir, relPath), "utf8");
      expect(svg.toUpperCase(), `${relPath} must not retain old #1F6F63`).not.toContain("#1F6F63");
      expect(svg.toUpperCase(), `${relPath} must not contain #4682B4`).not.toContain("#4682B4");
      expect(svg.toUpperCase(), `${relPath} must not contain #26A69A`).not.toContain("#26A69A");
      expect(svg).not.toMatch(/<text[\s>]/i);
    }

    const coastalTealSvgs = [
      "public/longecho/longecho-mark.svg",
      "public/longecho/longecho-mark-inverted.svg",
      "public/longecho/mipa-mark-icon.svg",
      "public/longecho/longecho-wordmark.svg",
      "public/longecho/longecho-lockup-horizontal.svg",
      "public/longecho/longecho-lockup-horizontal-inverted.svg",
      "public/longecho/longecho-lockup-stacked.svg",
      "public/favicon.svg"
    ];

    for (const relPath of coastalTealSvgs) {
      const svg = fs.readFileSync(path.join(rootDir, relPath), "utf8");
      expect(svg, `${relPath} should use #0F766E Coastal Teal`).toContain("#0F766E");
    }

    const waveMarkSvg = fs.readFileSync(path.join(rootDir, "public/longecho/longecho-mark.svg"), "utf8");
    expect(waveMarkSvg).toContain('viewBox="0 0 512 512"');
    expect(waveMarkSvg).toContain("M114.32 90.21");
    expect(waveMarkSvg).toContain("M120.71 252.98");
    expect(waveMarkSvg).toContain('fill="#F7F8F8"');
    expect(waveMarkSvg).toContain('stroke="#0F766E"');
    expect(waveMarkSvg).not.toContain('cx="256" cy="256" r="150"');
    const cornerLineIdx = waveMarkSvg.indexOf('<line x1="406.72"');
    const boxIdx = waveMarkSvg.indexOf("M114.32 90.21");
    const waveIdx = waveMarkSvg.indexOf("M120.71 252.98");
    expect(cornerLineIdx).toBeGreaterThan(-1);
    expect(boxIdx).toBeGreaterThan(cornerLineIdx);
    expect(waveIdx).toBeGreaterThan(boxIdx);

    const faviconSvg = fs.readFileSync(path.join(rootDir, "public/favicon.svg"), "utf8");
    expect(faviconSvg).toBe(waveMarkSvg);

    const waveMarkInvSvg = fs.readFileSync(
      path.join(rootDir, "public/longecho/longecho-mark-inverted.svg"),
      "utf8"
    );
    expect(waveMarkInvSvg).toContain('viewBox="0 0 512 512"');
    expect(waveMarkInvSvg).toContain("M114.32 90.21");
    expect(waveMarkInvSvg).toContain('fill="#0F766E"');
    expect(waveMarkInvSvg).toContain('stroke="#fff"');
    expect(contrastRatio("#FFFFFF", "#0F766E")).toBeGreaterThanOrEqual(4.5);

    const markSvg = fs.readFileSync(path.join(rootDir, "public/longecho/mipa-mark-icon.svg"), "utf8");
    expect(markSvg).toContain('viewBox="0 0 512 512"');
    expect(markSvg).toContain('<circle cx="256" cy="256" r="150"');
    expect(markSvg).toContain('rx="104" fill="#0F766E"');

    const lightWordmark = fs.readFileSync(
      path.join(rootDir, "public/longecho/longecho-wordmark.svg"),
      "utf8"
    );
    expect(lightWordmark).toContain('fill="#0F766E"');

    const lockupH = fs.readFileSync(
      path.join(rootDir, "public/longecho/longecho-lockup-horizontal.svg"),
      "utf8"
    );
    expect(lockupH).toContain('viewBox="0 0 1339.46 410.92"');
    expect(lockupH).toContain("A20.60 20.60");
    expect(lockupH).toContain('stroke="#0F766E"');
    expect(lockupH).toContain('fill="#0F766E"');
    expect(lockupH).not.toContain('cx="256" cy="256" r="150"');

    const lockupHInv = fs.readFileSync(
      path.join(rootDir, "public/longecho/longecho-lockup-horizontal-inverted.svg"),
      "utf8"
    );
    expect(lockupHInv).toContain('viewBox="0 0 1339.46 410.92"');
    expect(lockupHInv).toContain("A20.60 20.60");
    expect(lockupHInv).toContain('fill="#0F766E"');
    expect(lockupHInv).toContain('stroke="#fff"');
    expect(lockupHInv).toContain('fill="#fff"');

    const lockupS = fs.readFileSync(
      path.join(rootDir, "public/longecho/longecho-lockup-stacked.svg"),
      "utf8"
    );
    expect(lockupS).toContain('viewBox="0 0 947.40 633.72"');
    expect(lockupS).toContain("A20.60 20.60");
    expect(lockupS).toContain('stroke="#0F766E"');
    expect(lockupS).toContain('fill="#0F766E"');
    expect(lockupS).not.toContain('cx="256" cy="256" r="150"');

    const darkWordmark = fs.readFileSync(
      path.join(rootDir, "public/longecho/longecho-wordmark-dark.svg"),
      "utf8"
    );
    expect(darkWordmark).toContain('fill="#2DD4BF"');
    expect(darkWordmark.toUpperCase()).not.toContain('FILL="#FFFFFF"');
    expect(darkWordmark.toUpperCase()).not.toContain("#4DB6AC");
    expect(darkWordmark).toContain('viewBox="0 34 830 178"');
  });

  it("verifies WCAG contrast ratios for light and dark theme tokens", () => {
    expect(contrastRatio("#0F766E", "#FFFFFF")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio("#0F172A", "#F8FAFC")).toBeGreaterThanOrEqual(12);
    expect(contrastRatio("#2DD4BF", "#0B1219")).toBeGreaterThanOrEqual(7.0);
    expect(contrastRatio("#2DD4BF", "#111C26")).toBeGreaterThanOrEqual(7.0);
    expect(contrastRatio("#F1F5F9", "#111C26")).toBeGreaterThanOrEqual(12);
  });

  it("persists, migrates, and toggles themes safely via themeManager.js", () => {
    expect(normalizeThemeMode("DARK")).toBe("dark");
    expect(normalizeThemeMode("invalid")).toBe("light");

    const emptyStorage = createMemoryStorage();
    expect(readStoredTheme(emptyStorage)).toBe("light");

    const corruptStorage = createMemoryStorage({ [THEME_STORAGE_KEY]: "{not-json" });
    expect(readStoredTheme(corruptStorage)).toBe("light");

    const legacyStorage = createMemoryStorage({ [THEME_STORAGE_KEY]: "dark" });
    expect(readStoredTheme(legacyStorage)).toBe("dark");

    expect(persistTheme("dark", emptyStorage)).toBe(true);
    expect(JSON.parse(emptyStorage.getItem(THEME_STORAGE_KEY))).toEqual({
      version: THEME_SCHEMA_VERSION,
      mode: "dark"
    });
    expect(readStoredTheme(emptyStorage)).toBe("dark");

    const fakeQ = { dark: { isActive: false, set: vi.fn((v) => { fakeQ.dark.isActive = v; }) } };
    expect(initStoredTheme(fakeQ, { storage: emptyStorage, doc: document })).toBe("dark");
    expect(fakeQ.dark.set).toHaveBeenCalledWith(true);
    expect(document.body.classList.contains("body--dark")).toBe(true);
    expect(document.documentElement.dataset.theme).toBe("dark");

    // Idempotent re-apply
    expect(applyTheme(fakeQ, "dark", document)).toBe("dark");
    expect(document.body.classList.contains("body--light")).toBe(false);

    const toggled = toggleThemeMode(fakeQ, { storage: emptyStorage, doc: document, source: "unit" });
    expect(toggled).toBe("light");
    expect(fakeQ.dark.isActive).toBe(false);
    expect(document.body.classList.contains("body--light")).toBe(true);
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(readStoredTheme(emptyStorage)).toBe("light");
  });

  it("renders frosted-glass header and interactive dark/light toggle in Layout.vue", async () => {
    const wrappers = [];
    const { wrapper, darkMock } = mountLayoutForThemeTest({ dark: false });
    wrappers.push(wrapper);

    const header = wrapper.find('[data-testid="app-header"]');
    expect(header.exists()).toBe(true);
    expect(header.classes()).toContain("le-header-glass");

    const toggleBtn = wrapper.find('[data-testid="header-theme-toggle-btn"]');
    expect(toggleBtn.exists()).toBe(true);
    expect(toggleBtn.attributes("aria-pressed")).toBe("false");
    expect(wrapper.find('[data-testid="header-brand-lockup"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="header-brand-lockup-img"]').attributes("src")).toBe(
      "/longecho/longecho-lockup-horizontal.svg"
    );

    await toggleBtn.trigger("click");
    expect(darkMock.set).toHaveBeenCalledWith(true);
    expect(toggleBtn.attributes("aria-pressed")).toBe("true");
    expect(wrapper.find('[data-testid="header-brand-lockup-img"]').attributes("src")).toBe(
      "/longecho/longecho-lockup-horizontal-inverted.svg"
    );

    await toggleBtn.trigger("click");
    expect(darkMock.set).toHaveBeenCalledWith(false);
    expect(toggleBtn.attributes("aria-pressed")).toBe("false");
    expect(wrapper.find('[data-testid="header-brand-lockup-img"]').attributes("src")).toBe(
      "/longecho/longecho-lockup-horizontal.svg"
    );

    initFeatureFlags({ flags: { globalDesignSystemZen: { enabled: false } } });
    const { wrapper: flagOffWrapper } = mountLayoutForThemeTest({ dark: false });
    wrappers.push(flagOffWrapper);
    expect(flagOffWrapper.find('[data-testid="app-header"]').classes()).not.toContain(
      "le-header-glass"
    );

    while (wrappers.length) {
      wrappers.pop().unmount();
    }
  });

  it("provides full i18n parity for theme toggle keys across all 5 locales without forbidden characters", () => {
    const keys = ["themeToggleLight", "themeToggleDark", "themeLightLabel", "themeDarkLabel"];
    for (const locale of ["en-us", "zh-tw", "zh-cn", "es", "ja"]) {
      for (const k of keys) {
        const val = messages[locale][k];
        expect(typeof val, `${locale}.${k} missing`).toBe("string");
        expect(val.trim().length, `${locale}.${k} empty`).toBeGreaterThan(0);
        expect(val).not.toMatch(/[@|{]/);
      }
    }
  });

  it("removes legacy steel-blue and old-teal RGB literals from landing, playground, and empty state components", () => {
    const targets = [
      "src/pages/PageLanding.vue",
      "src/components/Model/LeveragePlayground.vue",
      "src/components/Shared/EmptyState.vue"
    ];
    for (const relPath of targets) {
      const content = fs.readFileSync(path.join(rootDir, relPath), "utf8");
      expect(content.toLowerCase(), `${relPath} must not contain #4682b4`).not.toContain("#4682b4");
      expect(content, `${relPath} must not contain 70, 130, 180`).not.toMatch(/70,\s*130,\s*180/);
      expect(content.toLowerCase(), `${relPath} must not contain #1f6f63`).not.toContain("#1f6f63");
      expect(content, `${relPath} must not contain 31, 111, 99`).not.toMatch(/31,\s*111,\s*99/);
    }
  });

  it("todo590: renders reactive Coastal Teal / Slate Indigo wave mark on PageLanding.vue hero", () => {
    const mountLandingWithTheme = (dark) => {
      const store = createPinia();
      setActivePinia(store);
      useAuthStore(store).$patch({ loggedIn: false });
      return mount(PageLanding, {
        global: {
          plugins: [
            [Quasar, { components }],
            store,
            createI18n({ legacy: true, locale: "en-us", messages })
          ],
          mocks: {
            $q: {
              dark: { isActive: dark },
              screen: { gt: { xs: true, sm: true, md: true }, lt: { md: false, sm: false } }
            }
          },
          stubs: {
            "q-page": { template: "<div class='q-page'><slot /></div>" },
            "router-link": { template: "<a><slot /></a>" },
            "q-slider": { template: "<input type='range' />" }
          }
        }
      });
    };

    const lightLanding = mountLandingWithTheme(false);
    expect(lightLanding.find('[data-testid="landing-brand-lockup"]').exists()).toBe(true);
    expect(lightLanding.find('[data-testid="landing-brand-mark"]').attributes("src")).toBe(
      "/longecho/longecho-mark.svg"
    );
    expect(lightLanding.find("img.landing-wordmark").attributes("src")).toBe(
      "/longecho/longecho-wordmark.svg"
    );
    lightLanding.unmount();

    const darkLanding = mountLandingWithTheme(true);
    expect(darkLanding.find('[data-testid="landing-brand-mark"]').attributes("src")).toBe(
      "/longecho/longecho-mark-inverted.svg"
    );
    expect(darkLanding.find("img.landing-wordmark").attributes("src")).toBe(
      "/longecho/longecho-wordmark-dark.svg"
    );
    darkLanding.unmount();
  });

  it("todo590: configures PWA manifest and hosting cache-busting headers for Longecho assets", () => {
    const pwaManifest = JSON.parse(
      fs.readFileSync(path.join(rootDir, "src-pwa/manifest.json"), "utf8")
    );
    expect(pwaManifest.theme_color).toBe("#0F766E");
    expect(pwaManifest.icons.some((icon) => icon.src === "longecho/longecho-mark.svg")).toBe(true);

    const firebaseJson = JSON.parse(
      fs.readFileSync(path.join(rootDir, "firebase.json"), "utf8")
    );
    const headers = firebaseJson.hosting?.headers || [];
    const longechoHeaders = headers.find((h) => h.source === "/longecho/**");
    const faviconIcoHeaders = headers.find((h) => h.source === "/favicon.ico");
    const faviconHeaders = headers.find((h) => h.source === "/favicon.svg");
    const iconsHeaders = headers.find((h) => h.source === "/icons/**");
    const manifestHeaders = headers.find((h) => h.source === "/manifest.json");
    expect(longechoHeaders?.headers?.[0]).toEqual({
      key: "Cache-Control",
      value: "public, max-age=0, must-revalidate"
    });
    expect(faviconIcoHeaders?.headers?.[0]).toEqual({
      key: "Cache-Control",
      value: "public, max-age=0, must-revalidate"
    });
    expect(faviconHeaders?.headers?.[0]).toEqual({
      key: "Cache-Control",
      value: "public, max-age=0, must-revalidate"
    });
    expect(iconsHeaders?.headers?.[0]).toEqual({
      key: "Cache-Control",
      value: "public, max-age=0, must-revalidate"
    });
    expect(manifestHeaders?.headers?.[0]).toEqual({
      key: "Cache-Control",
      value: "public, max-age=0, must-revalidate"
    });
  });

  it("renders OrgCard.vue as a light card with a Coastal Teal accent strip (no bg-primary, no dark filled header)", () => {
    const store = createPinia();
    setActivePinia(store);
    useAuthStore(store).$patch({ loggedIn: true, userId: "u1" });

    const wrapper = mount(OrgCard, {
      props: {
        id: "org-1",
        org: {
          name: "Mipa Ops",
          nameSlug: "mipa-ops",
          goal: "Maximize mission impact per dollar deployed",
          isSample: true,
          users: ["u1"],
          superAdmins: ["u1"]
        }
      },
      global: {
        plugins: [
          [Quasar, { components }],
          store,
          createI18n({ legacy: true, locale: "en-us", messages })
        ],
        stubs: {
          "router-link": { template: "<a><slot /></a>" },
          "edit-org": true,
          "ai-usage-meter": true
        }
      }
    });

    const cardHeader = wrapper.find('[data-testid="org-card-header"]');
    expect(cardHeader.exists()).toBe(true);
    expect(cardHeader.classes()).toContain("org-card-header");
    expect(cardHeader.classes()).not.toContain("bg-primary");
    expect(cardHeader.text()).toContain("Mipa Ops");
    expect(wrapper.find(".org-sample-badge").exists()).toBe(true);
    expect(wrapper.findAll(".org-nav-icon").length).toBe(4);
    wrapper.unmount();

    for (const relPath of ["src/components/Orgs/OrgCard.vue", "src/pages/PageOrgs.vue"]) {
      const content = fs.readFileSync(path.join(rootDir, relPath), "utf8");
      expect(content.toLowerCase(), `${relPath} must use Coastal Teal #0f766e`).toContain("#0f766e");
      expect(content.toLowerCase(), `${relPath} must not retain #4682b4`).not.toContain("#4682b4");
      expect(content.toLowerCase(), `${relPath} must not retain #1f6f63`).not.toContain("#1f6f63");
      expect(content.toLowerCase(), `${relPath} must not retain #26a69a`).not.toContain("#26a69a");
    }

    const orgCardSrc = fs.readFileSync(path.join(rootDir, "src/components/Orgs/OrgCard.vue"), "utf8");
    expect(orgCardSrc).not.toContain("bg-primary");
    // The card header carries no filled dark block; the accent is a top border on the card.
    expect(orgCardSrc).not.toContain("linear-gradient");
    expect(orgCardSrc).toContain("border-top: 3px solid #0f766e");
  });
});
