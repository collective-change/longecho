import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { mount } from "@vue/test-utils";
import * as All from "quasar";
import { createPinia } from "pinia";
import { useAuthStore } from "@/store/store-auth";
import { createI18n } from "vue-i18n";
import messages from "@/i18n";
import PageLanding from "@/pages/PageLanding.vue";
import { initFeatureFlags, resetFeatureFlags } from "@/utils/featureFlags";

const { Quasar } = All;
const components = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

function mountLanding(locale = "en-us", options = {}) {
  const store = createPinia();
  useAuthStore(store).$patch({ loggedIn: false });
  const missingKeys = [];
  const i18n = createI18n({
    legacy: true,
    locale,
    messages,
    missing: (_loc, key) => missingKeys.push(key)
  });

  const mocks = {};
  if (typeof options.dark === "boolean") {
    mocks.$q = {
      dark: { isActive: options.dark },
      screen: { gt: { xs: true, sm: true, md: true }, lt: { md: false, sm: false } }
    };
  }

  const wrapper = mount(PageLanding, {
    global: {
      plugins: [[Quasar, { components }], store, i18n],
      mocks,
      stubs: {
        "q-page": {
          template: "<div class='q-page'><slot /></div>"
        },
        "router-link": {
          props: ["to"],
          template: "<a :href='to'><slot /></a>"
        },
        "q-slider": {
          props: ["modelValue", "min", "max", "step"],
          emits: ["update:modelValue"],
          template:
            "<input type='range' class='q-slider' :min='min' :max='max' :step='step' :value='modelValue' @input=\"$emit('update:modelValue', Number($event.target.value))\" />"
        }
      }
    }
  });

  return { wrapper, missingKeys };
}

describe("PageLanding.vue", () => {
  beforeEach(() => {
    resetFeatureFlags();
  });

  afterEach(() => {
    resetFeatureFlags();
  });

  it("renders the English empathy-first hero headline and CTAs", () => {
    const { wrapper } = mountLanding("en-us");
    expect(wrapper.text()).toContain("See what your choices actually change — before you spend");
    expect(wrapper.text()).toContain("Get started free");
    expect(wrapper.text()).toContain("Try the 30-second demo");
    expect(wrapper.text()).not.toContain("Request Early Access");
    expect(wrapper.text()).toContain("Map your system");
    expect(wrapper.text()).toContain("Simulate interventions");
    expect(wrapper.text()).toContain("Rank by leverage");
  });

  it("renders the Traditional Chinese hero headline and Chinese leverage term", () => {
    const { wrapper } = mountLanding("zh-tw");
    expect(wrapper.text()).toContain("在投入資源之前，先看見每個選擇真正會改變什麼");
    expect(wrapper.text()).toContain("免費開始使用");
    expect(wrapper.text()).toContain("先試玩 30 秒互動試算");
    expect(wrapper.text()).not.toContain("申請先導體驗");
    expect(wrapper.text()).toContain("建立系統模型");
    expect(wrapper.text()).toContain("模擬行動方案");
    expect(wrapper.text()).toContain("依效應比排序");
  });

  it("MIPA-60: links visitors directly to the public /m/sample dossier in both languages", () => {
    const { wrapper: enWrapper } = mountLanding("en-us");
    const enLink = enWrapper.find('[data-testid="landing-demo-link"]');
    expect(enLink.exists()).toBe(true);
    expect(enLink.attributes("href")).toBe("/m/sample");
    expect(enLink.text()).toContain("Explore live sample dossier");

    const { wrapper: zhWrapper } = mountLanding("zh-tw");
    const zhLink = zhWrapper.find('[data-testid="landing-demo-link"]');
    expect(zhLink.exists()).toBe(true);
    expect(zhLink.attributes("href")).toBe("/m/sample");
    expect(zhLink.text()).toContain("瀏覽互動範例決策檔案");
  });

  it("MIPA-61: landing copy names supported sectors and states the single-seat free-tier boundary", () => {
    const { wrapper: enWrapper } = mountLanding("en-us");
    const enText = enWrapper.text();
    for (const sector of ["business", "non-profit", "government", "community", "mission-driven"]) {
      expect(enText.toLowerCase()).toContain(sector);
    }
    expect(enText).toContain("1 active model builder");
    expect(enText).not.toContain("Free for NGOs, researchers, and mission-driven teams");

    const { wrapper: zhWrapper } = mountLanding("zh-tw");
    const zhText = zhWrapper.text();
    for (const term of ["企業", "非營利組織", "政府機關", "社區", "使命導向"]) {
      expect(zhText).toContain(term);
    }
    expect(zhText).toContain("1 個建模席位");
  });

  it("MIPA-61: updates all five locales cleanly with no English leaks or simplified characters in zh-tw", () => {
    const keys = ["landingWhyP2", "landingTrustP3Desc", "landingCtaSubtitle"];
    const simplifiedRegex = /[将动态拟带业营组织机关区团体专计复杂运转据应决协适亲个负领队单费读检视连结则]/;

    for (const locale of ["en-us", "zh-tw", "zh-cn", "es", "ja"]) {
      for (const key of keys) {
        const val = messages[locale][key];
        expect(typeof val).toBe("string");
        expect(val.trim().length).toBeGreaterThan(20);
        if (locale === "zh-tw" || locale === "zh-cn" || locale === "ja") {
          expect(val).not.toMatch(/[A-Za-z]{2,}/);
        }
        if (locale === "zh-tw") {
          expect(val).not.toMatch(simplifiedRegex);
        }
        if (locale === "es") {
          expect(val).toMatch(/empresas|organizaciones sin fines de lucro/i);
          expect(val).not.toContain("Free for NGOs");
          expect(val).not.toContain("social change");
        }
      }
    }
  });

  it("MIPA-65: renders the hero badge with wrap-capable class and full untruncated text in en-us and zh-tw", () => {
    for (const locale of ["en-us", "zh-tw"]) {
      const { wrapper } = mountLanding(locale);
      const badge = wrapper.find('[data-testid="landing-hero-badge"]');
      expect(badge.exists()).toBe(true);
      expect(badge.classes()).toContain("hero-badge");
      expect(badge.text()).toContain(messages[locale].landingHeroBadge);
    }
  });

  describe("todo570: Warm Zen Landing Page Overhaul", () => {
    it("embeds the interactive 30-second simulator seamlessly inside the hero section", () => {
      const { wrapper } = mountLanding("en-us");
      const hero = wrapper.find('[data-testid="landing-hero"]');
      expect(hero.exists()).toBe(true);
      const embeddedSimulator = hero.find('[data-testid="leverage-playground"]');
      expect(embeddedSimulator.exists()).toBe(true);
      expect(embeddedSimulator.classes()).toContain("leverage-playground--hero");
      expect(wrapper.find('[data-testid="landing-jump-demo-btn"]').exists()).toBe(true);
    });

    it("renders all upgraded narrative, 1:1 parity proof, trust, CTA, and footer sections", () => {
      const { wrapper } = mountLanding("en-us");
      for (const testId of [
        "landing-why-section",
        "landing-relief-aside",
        "landing-steps-section",
        "landing-proof-section",
        "landing-trust-section",
        "landing-cta-section",
        "landing-footer"
      ]) {
        expect(wrapper.find(`[data-testid="${testId}"]`).exists()).toBe(true);
      }
      expect(wrapper.text()).toContain("1:1 parity");
      expect(wrapper.text()).toContain("a quiet convenience, never a bureaucratic hoop");
    });

    it("leads with relief and help rather than compliance or regulatory bureaucracy", () => {
      const { wrapper: enWrapper } = mountLanding("en-us");
      const enHeroText = enWrapper.find('[data-testid="landing-hero"]').text().toLowerCase();
      expect(enHeroText).toContain("helps you");
      expect(enHeroText).not.toContain("compliance");
      expect(enHeroText).not.toContain("mandate");
      expect(enHeroText).not.toContain("audit log");

      const { wrapper: zhWrapper } = mountLanding("zh-tw");
      const zhText = zhWrapper.text();
      expect(zhText).toContain("一比一對等承諾");
      expect(zhText).toContain("從來不是為了應付行政表單");
      expect(zhText).not.toContain("合規");
      expect(zhText).not.toContain("法遵");
    });

    it("verifies pure native zh-tw copy without awkward machine-translation artifacts", () => {
      const { wrapper } = mountLanding("zh-tw");
      const zhText = wrapper.text();
      for (const awkwardPhrase of ["衝擊力", "多元時間尺度", "可稽核", "凝聚最高效益共識"]) {
        expect(zhText).not.toContain(awkwardPhrase);
      }
    });

    it("maintains full landing* i18n key parity and zero missing keys across all 5 locales", () => {
      const landingKeysOf = (locale) =>
        Object.keys(messages[locale]).filter((k) => k.startsWith("landing")).sort();
      const expectedKeys = landingKeysOf("en-us");
      expect(expectedKeys.length).toBeGreaterThanOrEqual(45);

      for (const locale of ["en-us", "zh-tw", "zh-cn", "es", "ja"]) {
        expect(landingKeysOf(locale)).toEqual(expectedKeys);
        const { wrapper, missingKeys } = mountLanding(locale);
        expect(missingKeys, `Missing i18n keys in locale '${locale}'`).toEqual([]);
        expect(wrapper.find('[data-testid="landing-proof-section"]').exists()).toBe(true);
      }
    });

    it("switches wordmark for light and dark themes and honors landingPageZenRedesign feature flag", () => {
      const { wrapper: lightWrapper } = mountLanding("en-us", { dark: false });
      expect(lightWrapper.find(".landing-wordmark").attributes("src")).toBe(
        "/longecho/longecho-wordmark.svg"
      );
      expect(lightWrapper.find(".landing-page").classes()).toContain("landing-zen");

      const { wrapper: darkWrapper } = mountLanding("en-us", { dark: true });
      expect(darkWrapper.find(".landing-wordmark").attributes("src")).toBe(
        "/longecho/longecho-wordmark-dark.svg"
      );
      expect(darkWrapper.find(".landing-page").classes()).toContain("is-dark");

      initFeatureFlags({ flags: { landingPageZenRedesign: { enabled: false } } });
      const { wrapper: flagOffWrapper } = mountLanding("en-us");
      expect(flagOffWrapper.find(".landing-page").classes()).not.toContain("landing-zen");
      expect(flagOffWrapper.find('[data-testid="landing-primary-cta"]').exists()).toBe(true);
    });

    it("enforces responsive CSS, reduced-motion, tabular numerals, and dark mode styling guardrails", () => {
      const root = process.cwd();
      const landingVue = fs.readFileSync(path.join(root, "src/pages/PageLanding.vue"), "utf8");
      const playgroundVue = fs.readFileSync(
        path.join(root, "src/components/Model/LeveragePlayground.vue"),
        "utf8"
      );

      expect(landingVue).toContain("overflow-x: clip");
      expect(landingVue).toContain("clamp(");
      expect(landingVue).toContain("prefers-reduced-motion: reduce");
      expect(landingVue).toContain("body.body--dark .landing-page");

      expect(playgroundVue).toContain("tabular-nums");
      expect(playgroundVue).toContain("prefers-reduced-motion: reduce");
      expect(playgroundVue).toContain("thumb-size=\"22px\"");
      expect(playgroundVue).toContain("body.body--dark .leverage-playground");
      expect(playgroundVue).not.toContain(" py-xs ");
      expect(playgroundVue).toContain("q-py-xs text-weight-bold winner-badge");
      expect(playgroundVue).not.toContain("playground-cta-actions row items-center q-gutter-sm");
      expect(landingVue).not.toContain("hero-cta-row row items-center justify-center q-gutter-sm");
      expect(landingVue).toContain("gap: 12px;");
      expect(landingVue).toContain("zenFadeLift");
      expect(landingVue).toContain(".cta-btn:focus-visible");
      expect(landingVue).toContain(".cta-btn--glass:hover");
      expect(playgroundVue).toContain('role="tab"');
      expect(playgroundVue).toContain(":aria-selected");
      expect(playgroundVue).toContain(":color=\"isDark ? 'teal-4' : 'teal-8'\"");
      expect(playgroundVue).toContain(".playground-create-btn:focus-visible");
      expect(landingVue).toContain("flex-wrap: nowrap");
      expect(landingVue).toContain("overflow-wrap: break-word");
      expect(messages["zh-tw"].landingViewSource).toBe("瀏覽開放原始碼");
      expect(messages["zh-tw"].playgroundFactorsHeading).toBe("模型關鍵因素");
    });

    it("localizes hero sign-in CTA across all locales without leaking English 'Log in'", () => {
      const expectedByLocale = {
        "en-us": "Sign in",
        "zh-tw": "登入帳號",
        "zh-cn": "登录账号",
        es: "Iniciar sesión",
        ja: "ログイン"
      };

      for (const [locale, expectedLabel] of Object.entries(expectedByLocale)) {
        const { wrapper } = mountLanding(locale);
        const loginCta = wrapper.find('[data-testid="landing-login-cta"]');
        expect(loginCta.exists()).toBe(true);
        expect(loginCta.text()).toContain(expectedLabel);
        if (locale === "es" || locale === "ja") {
          expect(loginCta.text()).not.toContain("Log in");
        }
      }
    });

    it("localizes Spanish landingGetStarted CTA and scrolls smoothly to hero simulator on button click", async () => {
      expect(messages.es.landingGetStarted).toBe("Comenzar gratis");

      const { wrapper } = mountLanding("en-us");
      const scrollSpy = vi.fn();
      wrapper.vm.$refs.heroSimulator.scrollIntoView = scrollSpy;

      await wrapper.find('[data-testid="landing-jump-demo-btn"]').trigger("click");
      expect(scrollSpy).toHaveBeenCalledTimes(1);
    });
  });
});
