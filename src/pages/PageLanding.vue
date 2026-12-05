<template>
  <q-page
    class="landing-page"
    :class="{
      'landing-zen': isZenRedesign,
      'is-dark': isDark
    }"
  >
    <!-- Section 1: Empathy-First Hero + Seamlessly Embedded 30-Second Simulator -->
    <section class="landing-hero" data-testid="landing-hero">
      <div class="landing-container hero-inner">
        <div class="hero-editorial text-center">
          <div class="hero-wordmark-wrap" data-testid="landing-brand-lockup">
            <img
              :src="markSrc"
              alt=""
              aria-hidden="true"
              class="landing-brand-mark"
              data-testid="landing-brand-mark"
            />
            <img
              :src="wordmarkSrc"
              alt="Longecho"
              class="landing-wordmark"
            />
          </div>

          <q-badge
            data-testid="landing-hero-badge"
            class="hero-badge q-px-md q-py-xs text-subtitle2 text-weight-medium q-mb-md"
          >
            <q-icon name="spa" size="16px" class="q-mr-xs" />
            <span>{{ $t("landingHeroBadge") }}</span>
          </q-badge>

          <h1 class="hero-title q-my-sm">
            {{ $t("landingHeroTitle") }}
          </h1>

          <p class="hero-subtitle q-mt-md q-mb-lg">
            {{ $t("landingHeroSubtitle") }}
          </p>

          <!-- Primary & Secondary Instant CTAs -->
          <div class="hero-cta-row row items-center justify-center q-mb-md">
            <q-btn
              to="/auth?tab=register"
              unelevated
              size="lg"
              no-caps
              icon-right="arrow_forward"
              :label="$t('landingGetStarted')"
              class="cta-btn cta-btn--primary"
              data-testid="landing-primary-cta"
              @click="trackCta('hero_primary')"
            />
            <q-btn
              flat
              size="lg"
              no-caps
              icon="tune"
              :label="$t('landingJumpToDemo')"
              class="cta-btn cta-btn--glass"
              data-testid="landing-jump-demo-btn"
              @click="scrollToSimulator"
            />
            <q-btn
              to="/auth?tab=login"
              flat
              size="lg"
              no-caps
              icon="login"
              :label="$t('landingSignIn')"
              class="cta-btn cta-btn--ghost"
              data-testid="landing-login-cta"
              @click="trackCta('hero_login')"
            />
          </div>

          <!-- Quick Explorer Links -->
          <div class="hero-quick-links row items-center justify-center q-gutter-x-sm q-gutter-y-xs q-mb-lg text-caption">
            <router-link
              to="/playground"
              data-testid="landing-playground-link"
              class="quick-link text-weight-medium"
            >
              {{ $t("landingTryPlayground") }}
            </router-link>
            <span class="quick-sep" aria-hidden="true">·</span>
            <router-link
              to="/m/sample"
              data-testid="landing-demo-link"
              class="quick-link text-weight-medium"
            >
              {{ $t("landingViewDemo") }}
            </router-link>
            <span class="quick-sep" aria-hidden="true">·</span>
            <a
              href="https://github.com/collective-change/mipa"
              target="_blank"
              rel="noopener"
              class="quick-link text-weight-medium"
            >
              {{ $t("landingViewSource") }}
            </a>
          </div>
        </div>

        <!-- Seamlessly Embedded 30-Second Leverage Simulator -->
        <div
          id="hero-simulator"
          ref="heroSimulator"
          class="hero-simulator-stage"
          data-testid="landing-hero-simulator"
        >
          <div class="hero-simulator-frame">
            <leverage-playground
              variant="hero"
              :show-sample-link="true"
              :show-create-cta="true"
              :show-playground-link="true"
            />
          </div>
        </div>

        <!-- Subtle Highlight Micro-Pills -->
        <div class="hero-feature-pills row justify-center q-mt-lg">
          <div class="feature-pill">
            <q-icon name="memory" size="18px" class="feature-pill-icon q-mr-xs" />
            <span>{{ $t("landingFeatureBrowser") }}</span>
          </div>
          <div class="feature-pill">
            <q-icon name="format_quote" size="18px" class="feature-pill-icon q-mr-xs" />
            <span>{{ $t("landingFeatureLanguage") }}</span>
          </div>
          <div class="feature-pill">
            <q-icon name="balance" size="18px" class="feature-pill-icon q-mr-xs" />
            <span>{{ $t("landingFeatureLeverage") }}</span>
          </div>
        </div>
      </div>
    </section>

    <!-- Section 2: Decision Relief Comparison -->
    <section class="landing-section landing-section--paper" data-testid="landing-why-section">
      <div class="landing-container">
        <div class="section-header text-center q-mb-xl">
          <h2 class="section-title q-my-none">
            {{ $t("landingWhyTitle") }}
          </h2>
          <p class="section-subtitle q-mt-sm q-mb-none">
            {{ $t("landingWhySubtitle") }}
          </p>
        </div>

        <div class="row q-col-gutter-lg justify-center">
          <div class="col-12 col-md-6">
            <q-card flat bordered class="zen-card comparison-card comparison-card--before full-height">
              <q-card-section class="q-pa-lg">
                <div class="row items-center q-mb-md">
                  <q-avatar class="comparison-avatar comparison-avatar--before" icon="history_edu" />
                  <div class="text-h6 card-heading q-ml-md">
                    {{ $t("landingTraditionalPlanning") }}
                  </div>
                </div>
                <p class="text-body1 card-body leading-relaxed q-mb-none">
                  {{ $t("landingWhyP1") }}
                </p>
              </q-card-section>
            </q-card>
          </div>

          <div class="col-12 col-md-6">
            <q-card flat bordered class="zen-card comparison-card comparison-card--after full-height">
              <q-card-section class="q-pa-lg">
                <div class="row items-center q-mb-md">
                  <q-avatar class="comparison-avatar comparison-avatar--after" icon="auto_graph" />
                  <div class="text-h6 card-heading card-heading--accent q-ml-md">
                    {{ $t("landingMipaApproach") }}
                  </div>
                </div>
                <p class="text-body1 card-body leading-relaxed q-mb-none">
                  {{ $t("landingWhyP2") }}
                </p>
              </q-card-section>
            </q-card>
          </div>
        </div>

        <!-- Quiet Relief Aside: Sharing & Transparency as Convenience, Never Bureaucracy -->
        <div class="relief-aside q-mt-lg" data-testid="landing-relief-aside">
          <q-icon name="volunteer_activism" size="20px" class="relief-aside-icon" />
          <p class="relief-aside-text q-mb-none">
            {{ $t("landingReliefAside") }}
          </p>
        </div>
      </div>
    </section>

    <!-- Section 3: Three Calm Steps -->
    <section
      id="how-it-works"
      class="landing-section landing-section--warm"
      data-testid="landing-steps-section"
    >
      <div class="landing-container">
        <div class="section-header text-center q-mb-xl">
          <h2 class="section-title q-my-none">
            {{ $t("landingStepsHeading") }}
          </h2>
          <p class="section-subtitle q-mt-sm q-mb-none">
            {{ $t("landingStepsSubtitle") }}
          </p>
        </div>

        <div class="row q-col-gutter-lg">
          <div
            v-for="step in stepItems"
            :key="step.num"
            class="col-12 col-md-4"
          >
            <q-card flat bordered class="zen-card step-card full-height">
              <q-card-section class="q-pa-lg">
                <div class="row items-center justify-between q-mb-md">
                  <span class="step-medallion">{{ step.num }}</span>
                  <q-icon :name="step.icon" size="22px" class="step-icon" />
                </div>
                <div class="text-h5 text-weight-bold card-heading">
                  {{ $t(step.titleKey) }}
                </div>
                <div class="text-caption card-eyebrow text-weight-medium q-mt-xs q-mb-md">
                  {{ $t(step.subtitleKey) }}
                </div>
                <p class="text-body2 card-body leading-relaxed q-mb-none">
                  {{ $t(step.descKey) }}
                </p>
              </q-card-section>
            </q-card>
          </div>
        </div>
      </div>
    </section>

    <!-- Section 4: Real-World Relief & 1:1 Ethical Parity (Social Proof) -->
    <section class="landing-section landing-section--paper" data-testid="landing-proof-section">
      <div class="landing-container">
        <div class="section-header text-center q-mb-xl">
          <h2 class="section-title q-my-none">
            {{ $t("landingProofHeading") }}
          </h2>
          <p class="section-subtitle q-mt-sm q-mb-none">
            {{ $t("landingProofSubtitle") }}
          </p>
        </div>

        <div class="row q-col-gutter-lg">
          <div
            v-for="card in proofItems"
            :key="card.id"
            class="col-12 col-md-4"
          >
            <q-card flat bordered class="zen-card proof-card full-height">
              <q-card-section class="q-pa-lg">
                <div class="row items-center justify-between q-mb-md">
                  <span class="proof-tag text-caption text-weight-medium">
                    {{ $t(card.tagKey) }}
                  </span>
                  <q-icon :name="card.icon" size="20px" class="proof-icon" />
                </div>
                <h3 class="text-h6 text-weight-bold card-heading q-mt-none q-mb-sm">
                  {{ $t(card.titleKey) }}
                </h3>
                <p class="text-body2 card-body leading-relaxed q-mb-none">
                  {{ $t(card.descKey) }}
                </p>
              </q-card-section>
            </q-card>
          </div>
        </div>
      </div>
    </section>

    <!-- Section 5: Privacy, Sovereignty & Open Source -->
    <section class="landing-section landing-section--warm" data-testid="landing-trust-section">
      <div class="landing-container">
        <div class="section-header text-center q-mb-xl">
          <h2 class="section-title q-my-none">
            {{ $t("landingTrustHeading") }}
          </h2>
          <p class="section-subtitle q-mt-sm q-mb-none">
            {{ $t("landingTrustSubtitle") }}
          </p>
        </div>

        <div class="row q-col-gutter-lg">
          <div
            v-for="item in trustItems"
            :key="item.id"
            class="col-12 col-md-4"
          >
            <div class="zen-card trust-card full-height q-pa-lg">
              <q-avatar :class="item.avatarClass" :icon="item.icon" class="q-mb-md" />
              <div class="text-h6 card-heading text-weight-bold q-mb-xs">
                {{ $t(item.titleKey) }}
              </div>
              <p class="text-body2 card-body leading-relaxed q-mb-none">
                {{ $t(item.descKey) }}
              </p>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- Section 6: Calm Closing CTA -->
    <section class="landing-section cta-section" data-testid="landing-cta-section">
      <div class="landing-container">
        <div class="cta-glass-panel text-center">
          <h2 class="section-title q-my-none">
            {{ $t("landingCtaTitle") }}
          </h2>
          <p class="section-subtitle cta-subtitle q-mt-md q-mb-lg">
            {{ $t("landingCtaSubtitle") }}
          </p>
          <div class="hero-cta-row row justify-center">
            <q-btn
              to="/auth?tab=register"
              unelevated
              size="lg"
              no-caps
              icon-right="arrow_forward"
              :label="$t('landingCtaBtn')"
              class="cta-btn cta-btn--primary"
              data-testid="landing-footer-cta"
              @click="trackCta('footer_cta')"
            />
            <q-btn
              href="https://github.com/collective-change/mipa"
              target="_blank"
              rel="noopener"
              flat
              size="lg"
              no-caps
              icon="code"
              :label="$t('landingViewSource')"
              class="cta-btn cta-btn--ghost"
            />
          </div>
        </div>
      </div>
    </section>

    <!-- Section 7: Editorial Footer -->
    <footer class="landing-footer q-py-lg q-px-md" data-testid="landing-footer">
      <div class="landing-container">
        <div class="row items-center justify-between q-col-gutter-md">
          <div class="col-12 col-md-6 text-center text-md-left">
            <span class="text-weight-bold footer-brand">Longecho</span>
            <span class="q-mx-xs footer-sep" aria-hidden="true">·</span>
            <span class="text-caption footer-mission">{{ $t("landingFooterMission") }}</span>
          </div>
          <div class="col-12 col-md-6 text-center text-md-right footer-links-wrap">
            <router-link to="/about" class="footer-link">{{ $t("About") }}</router-link>
            <router-link to="/coverage" class="footer-link">{{ $t("missionCoverageLink") || "Mission Coverage" }}</router-link>
            <router-link to="/privacy" class="footer-link">{{ $t("Privacy") }}</router-link>
            <router-link to="/terms" class="footer-link">{{ $t("Terms") }}</router-link>
            <a
              href="https://github.com/collective-change/mipa#readme"
              target="_blank"
              rel="noopener"
              class="footer-link"
            >{{ $t("Documentation") }}</a>
            <a
              href="https://github.com/collective-change/mipa"
              target="_blank"
              rel="noopener"
              class="footer-link"
            >GitHub</a>
          </div>
        </div>
      </div>
    </footer>
  </q-page>
</template>

<script>
import LeveragePlayground from "@/components/Model/LeveragePlayground.vue";
import { isFeatureEnabled } from "@/utils/featureFlags";
import { logger } from "@/utils/logger";

export default {
  name: "PageLanding",
  components: {
    LeveragePlayground
  },
  data() {
    return {
      stepItems: [
        {
          num: "01",
          icon: "account_tree",
          titleKey: "landingStep1Title",
          subtitleKey: "landingStep1Subtitle",
          descKey: "landingStep1Desc"
        },
        {
          num: "02",
          icon: "timeline",
          titleKey: "landingStep2Title",
          subtitleKey: "landingStep2Subtitle",
          descKey: "landingStep2Desc"
        },
        {
          num: "03",
          icon: "insights",
          titleKey: "landingStep3Title",
          subtitleKey: "landingStep3Subtitle",
          descKey: "landingStep3Desc"
        }
      ],
      proofItems: [
        {
          id: "care",
          icon: "volunteer_activism",
          tagKey: "landingProof1Tag",
          titleKey: "landingProof1Title",
          descKey: "landingProof1Desc"
        },
        {
          id: "founders",
          icon: "trending_up",
          tagKey: "landingProof2Tag",
          titleKey: "landingProof2Title",
          descKey: "landingProof2Desc"
        },
        {
          id: "parity",
          icon: "balance",
          tagKey: "landingProof3Tag",
          titleKey: "landingProof3Title",
          descKey: "landingProof3Desc"
        }
      ],
      trustItems: [
        {
          id: "local",
          icon: "laptop_chromebook",
          avatarClass: "trust-avatar trust-avatar--teal",
          titleKey: "landingTrustP1Title",
          descKey: "landingTrustP1Desc"
        },
        {
          id: "byok",
          icon: "vpn_key",
          avatarClass: "trust-avatar trust-avatar--sage",
          titleKey: "landingTrustP2Title",
          descKey: "landingTrustP2Desc"
        },
        {
          id: "opensource",
          icon: "public",
          avatarClass: "trust-avatar trust-avatar--stone",
          titleKey: "landingTrustP3Title",
          descKey: "landingTrustP3Desc"
        }
      ]
    };
  },
  computed: {
    isZenRedesign() {
      return isFeatureEnabled("landingPageZenRedesign", {}, true);
    },
    isDark() {
      return Boolean(this.$q && this.$q.dark && this.$q.dark.isActive);
    },
    markSrc() {
      return this.isDark
        ? "/longecho/longecho-mark-inverted.svg"
        : "/longecho/longecho-mark.svg";
    },
    wordmarkSrc() {
      return this.isDark
        ? "/longecho/longecho-wordmark-dark.svg"
        : "/longecho/longecho-wordmark.svg";
    }
  },
  methods: {
    scrollToSimulator() {
      logger.debug("Landing jump to simulator", { action: "landing_jump_simulator" });
      const target = this.$refs.heroSimulator || document.getElementById("hero-simulator");
      if (target && typeof target.scrollIntoView === "function") {
        const reduced =
          typeof window !== "undefined" &&
          typeof window.matchMedia === "function" &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        target.scrollIntoView({
          behavior: reduced ? "auto" : "smooth",
          block: "start"
        });
      }
    },
    trackCta(source) {
      logger.debug("Landing CTA clicked", {
        action: "landing_cta_click",
        source
      });
    }
  }
};
</script>

<style scoped>
.landing-page {
  --zen-paper: #fcfbf8;
  --zen-warm: #f5f2eb;
  --zen-surface: rgba(255, 255, 255, 0.86);
  --zen-surface-solid: #ffffff;
  --zen-border: rgba(70, 130, 180, 0.14);
  --zen-border-subtle: rgba(120, 113, 108, 0.18);
  --zen-ink: #1e2423;
  --zen-ink-soft: #4b5553;
  --zen-ink-muted: #677270;
  --zen-teal: #4682b4;
  --zen-teal-hover: #3a6d96;
  --zen-teal-soft: #e6f4f1;
  --zen-terracotta: #b45348;
  --zen-terracotta-soft: #faeae7;
  --zen-amber-soft: #f5efe3;
  --zen-shadow-sm: 0 4px 16px rgba(28, 36, 34, 0.04);
  --zen-shadow-lg: 0 20px 50px rgba(24, 48, 44, 0.08);

  background-color: var(--zen-paper);
  color: var(--zen-ink);
  overflow-x: clip;
}

.landing-page.is-dark,
body.body--dark .landing-page {
  --zen-paper: #0f1514;
  --zen-warm: #151d1c;
  --zen-surface: rgba(22, 31, 30, 0.86);
  --zen-surface-solid: #172120;
  --zen-border: rgba(107, 163, 214, 0.24);
  --zen-border-subtle: rgba(148, 163, 184, 0.2);
  --zen-ink: #f1f5f4;
  --zen-ink-soft: #cbd5d3;
  --zen-ink-muted: #9aa7a5;
  --zen-teal: #7fb2da;
  --zen-teal-hover: #a9cce8;
  --zen-teal-soft: rgba(70, 130, 180, 0.28);
  --zen-terracotta: #f89389;
  --zen-terracotta-soft: rgba(180, 83, 72, 0.22);
  --zen-amber-soft: rgba(180, 140, 80, 0.16);
  --zen-shadow-sm: 0 6px 20px rgba(0, 0, 0, 0.28);
  --zen-shadow-lg: 0 24px 60px rgba(0, 0, 0, 0.42);
}

.landing-container {
  max-width: 1120px;
  margin: 0 auto;
}

/* Hero Section */
.landing-hero {
  position: relative;
  padding: 36px 24px 56px;
  background:
    radial-gradient(900px 420px at 14% -6%, rgba(70, 130, 180, 0.09), transparent 65%),
    radial-gradient(760px 380px at 88% 8%, rgba(214, 186, 140, 0.14), transparent 68%),
    linear-gradient(180deg, var(--zen-warm) 0%, var(--zen-paper) 58%);
}

.landing-page.is-dark .landing-hero,
body.body--dark .landing-hero {
  background:
    radial-gradient(900px 420px at 14% -6%, rgba(107, 163, 214, 0.12), transparent 65%),
    radial-gradient(760px 380px at 88% 8%, rgba(214, 186, 140, 0.08), transparent 68%),
    linear-gradient(180deg, #131c1a 0%, var(--zen-paper) 60%);
}

.hero-wordmark-wrap {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  margin-bottom: 12px;
}

.landing-brand-mark {
  height: 40px;
  width: 40px;
  border-radius: 10px;
  object-fit: contain;
  flex-shrink: 0;
}

.landing-wordmark {
  height: 36px;
  max-width: 100%;
  width: auto;
}

.hero-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: nowrap;
  padding: 6px 14px;
  background: var(--zen-teal-soft);
  color: var(--zen-teal);
  border: 1px solid var(--zen-border);
  border-radius: 999px;
  max-width: 100%;
  white-space: normal;
  justify-content: center;
  word-break: normal;
  overflow-wrap: break-word;
  text-align: center;
  line-height: 1.4;
}

.hero-badge :deep(.q-icon) {
  flex-shrink: 0;
}

.hero-title {
  font-size: clamp(1.9rem, 4.1vw, 3.25rem);
  font-weight: 800;
  line-height: 1.16;
  letter-spacing: -0.025em;
  color: var(--zen-ink);
  max-width: 880px;
  margin-left: auto;
  margin-right: auto;
}

.hero-subtitle {
  font-size: clamp(1rem, 1.5vw, 1.18rem);
  line-height: 1.65;
  color: var(--zen-ink-soft);
  max-width: 720px;
  margin-left: auto;
  margin-right: auto;
}

.hero-cta-row {
  flex-wrap: wrap;
  gap: 12px;
}

.cta-btn {
  min-height: 48px;
  padding: 0 24px;
  border-radius: 12px;
  font-weight: 600;
  letter-spacing: -0.01em;
  transition: background-color 0.2s ease, border-color 0.2s ease, color 0.2s ease, transform 0.18s ease, box-shadow 0.2s ease;
}

.cta-btn:focus-visible {
  outline: 2px solid var(--zen-teal);
  outline-offset: 2px;
}

.cta-btn--primary {
  background: var(--zen-teal);
  color: #ffffff;
  box-shadow: 0 8px 20px rgba(70, 130, 180, 0.22);
}

.cta-btn--primary:hover {
  background: var(--zen-teal-hover);
  transform: translateY(-1px);
}

.landing-page.is-dark .cta-btn--primary,
body.body--dark .landing-page .cta-btn--primary {
  color: #0b1412;
}

.cta-btn--glass {
  background: var(--zen-surface);
  color: var(--zen-teal);
  border: 1px solid var(--zen-border);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
}

.cta-btn--glass:hover {
  border-color: var(--zen-teal);
  background: var(--zen-surface-solid);
  transform: translateY(-1px);
}

.cta-btn--ghost {
  color: var(--zen-ink-soft);
}

.cta-btn--ghost:hover {
  color: var(--zen-teal);
}

.hero-quick-links {
  flex-wrap: wrap;
}

.quick-link {
  color: var(--zen-teal);
  text-decoration: none;
  padding: 4px 2px;
}

.quick-link:hover {
  text-decoration: underline;
}

.quick-link:focus-visible {
  outline: 2px solid var(--zen-teal);
  outline-offset: 2px;
  border-radius: 4px;
}

.quick-sep {
  color: var(--zen-ink-muted);
}

/* Embedded 30-Second Simulator Stage */
.hero-simulator-stage {
  scroll-margin-top: 72px;
}

.hero-simulator-frame {
  padding: 8px;
  border-radius: 22px;
  background: linear-gradient(135deg, rgba(70, 130, 180, 0.14), rgba(214, 186, 140, 0.2));
  box-shadow: var(--zen-shadow-lg);
}

.hero-feature-pills {
  flex-wrap: wrap;
  gap: 10px;
}

.feature-pill {
  display: inline-flex;
  align-items: center;
  background: var(--zen-surface);
  border: 1px solid var(--zen-border-subtle);
  border-radius: 999px;
  padding: 7px 14px;
  font-size: 13px;
  color: var(--zen-ink-soft);
  box-shadow: var(--zen-shadow-sm);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
}

.feature-pill-icon {
  color: var(--zen-teal);
}

/* Sections */
.landing-section {
  padding: 72px 24px;
}

.landing-section--paper {
  background-color: var(--zen-paper);
}

.landing-section--warm {
  background-color: var(--zen-warm);
  border-top: 1px solid var(--zen-border-subtle);
  border-bottom: 1px solid var(--zen-border-subtle);
}

.section-header {
  max-width: 720px;
  margin-left: auto;
  margin-right: auto;
}

.section-title {
  font-size: clamp(1.5rem, 2.8vw, 2.15rem);
  font-weight: 800;
  line-height: 1.24;
  letter-spacing: -0.02em;
  color: var(--zen-ink);
}

.section-subtitle {
  font-size: 1.05rem;
  line-height: 1.65;
  color: var(--zen-ink-soft);
}

.zen-card {
  background: var(--zen-surface);
  border: 1px solid var(--zen-border-subtle);
  border-radius: 16px;
  box-shadow: var(--zen-shadow-sm);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  transition: transform 0.22s ease, box-shadow 0.22s ease, border-color 0.22s ease;
}

.zen-card:hover {
  transform: translateY(-3px);
  box-shadow: var(--zen-shadow-lg);
}

.card-heading {
  color: var(--zen-ink);
  line-height: 1.3;
}

.card-heading--accent,
.card-eyebrow {
  color: var(--zen-teal);
}

.card-body {
  color: var(--zen-ink-soft);
}

.leading-relaxed {
  line-height: 1.7;
}

/* Comparison Cards */
.comparison-card--before {
  border-color: rgba(180, 83, 72, 0.24);
}

.comparison-card--after {
  border-color: var(--zen-border);
  background: linear-gradient(180deg, var(--zen-teal-soft) 0%, var(--zen-surface) 42%);
}

.comparison-avatar--before {
  background: var(--zen-terracotta-soft);
  color: var(--zen-terracotta);
}

.comparison-avatar--after {
  background: var(--zen-teal-soft);
  color: var(--zen-teal);
}

.relief-aside {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  max-width: 820px;
  margin-left: auto;
  margin-right: auto;
  padding: 16px 20px;
  border-radius: 14px;
  background: var(--zen-amber-soft);
  border: 1px solid var(--zen-border-subtle);
}

.relief-aside-icon {
  color: var(--zen-teal);
  flex-shrink: 0;
  margin-top: 2px;
}

.relief-aside-text {
  font-size: 0.95rem;
  line-height: 1.65;
  font-style: italic;
  color: var(--zen-ink-soft);
}

/* Steps */
.step-medallion {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 42px;
  height: 42px;
  border-radius: 12px;
  background: var(--zen-teal-soft);
  color: var(--zen-teal);
  font-size: 1.05rem;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
}

.step-icon,
.proof-icon {
  color: var(--zen-teal);
}

/* Social Proof Cards */
.proof-tag {
  display: inline-block;
  padding: 4px 10px;
  border-radius: 999px;
  background: var(--zen-teal-soft);
  color: var(--zen-teal);
}

/* Trust Cards */
.trust-card {
  border: 1px solid var(--zen-border-subtle);
  border-radius: 16px;
}

.trust-avatar--teal {
  background: var(--zen-teal-soft);
  color: var(--zen-teal);
}

.trust-avatar--sage {
  background: var(--zen-amber-soft);
  color: var(--zen-teal);
}

.trust-avatar--stone {
  background: var(--zen-terracotta-soft);
  color: var(--zen-terracotta);
}

/* Closing CTA */
.cta-section {
  background:
    radial-gradient(780px 320px at 50% 100%, rgba(70, 130, 180, 0.1), transparent 70%),
    var(--zen-paper);
}

.cta-glass-panel {
  padding: 48px 32px;
  border-radius: 22px;
  background: var(--zen-surface);
  border: 1px solid var(--zen-border);
  box-shadow: var(--zen-shadow-lg);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
}

.cta-subtitle {
  max-width: 760px;
  margin-left: auto;
  margin-right: auto;
}

/* Footer */
.landing-footer {
  background: var(--zen-warm);
  border-top: 1px solid var(--zen-border-subtle);
  color: var(--zen-ink-soft);
}

.footer-brand {
  color: var(--zen-teal);
}

.footer-sep,
.footer-mission {
  color: var(--zen-ink-muted);
}

.footer-links-wrap {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px 16px;
}

.footer-link {
  color: var(--zen-ink-soft);
  text-decoration: none;
  font-size: 13px;
}

.footer-link:hover {
  color: var(--zen-teal);
  text-decoration: underline;
}

.footer-link:focus-visible {
  outline: 2px solid var(--zen-teal);
  outline-offset: 2px;
  border-radius: 4px;
}

/* Responsive Breakpoints: Mobile (390px) & Tablet (768px) */
@media (max-width: 1023px) {
  .footer-links-wrap {
    justify-content: center;
  }
}

@media (max-width: 599px) {
  .landing-hero {
    padding: 24px 14px 40px;
  }

  .landing-section {
    padding: 48px 14px;
  }

  .hero-cta-row {
    flex-direction: column;
    align-items: stretch;
  }

  .cta-btn {
    width: 100%;
  }

  .hero-simulator-frame {
    padding: 5px;
    border-radius: 16px;
  }

  .cta-glass-panel {
    padding: 32px 18px;
    border-radius: 16px;
  }
}

@keyframes zenFadeLift {
  from {
    opacity: 0;
    transform: translateY(10px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.landing-page.landing-zen .hero-editorial {
  animation: zenFadeLift 0.45s cubic-bezier(0.22, 1, 0.36, 1) both;
}

.landing-page.landing-zen .hero-simulator-stage {
  animation: zenFadeLift 0.55s cubic-bezier(0.22, 1, 0.36, 1) 0.08s both;
}

@media (prefers-reduced-motion: reduce) {
  .landing-page.landing-zen .hero-editorial,
  .landing-page.landing-zen .hero-simulator-stage {
    animation: none;
  }

  .cta-btn,
  .zen-card {
    transition: none;
  }

  .cta-btn--primary:hover,
  .cta-btn--glass:hover,
  .zen-card:hover {
    transform: none;
  }
}
</style>
