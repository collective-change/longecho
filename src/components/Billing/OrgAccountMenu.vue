<template>
  <q-btn
    flat
    round
    dense
    :color="isDarkMode ? 'grey-3' : 'grey-8'"
    icon="account_circle"
    :aria-label="$t('Account')"
    aria-haspopup="menu"
    :aria-expanded="String(menuOpen)"
    data-testid="org-account-menu-btn"
  >
    <q-tooltip>{{ $t("Account") }}</q-tooltip>
    <q-menu
      v-model="menuOpen"
      anchor="bottom right"
      self="top right"
      :offset="[0, 8]"
      class="le-org-account-menu"
      data-testid="org-account-menu"
    >
      <q-list dense class="org-account-menu-list">
        <!-- Profile & Organization Identity -->
        <q-item class="q-py-sm">
          <q-item-section>
            <q-item-label class="text-weight-semibold ellipsis" data-testid="org-menu-header-title">
              {{ headerTitle }}
            </q-item-label>
            <q-item-label
              v-if="headerSubtitle"
              caption
              class="ellipsis"
              data-testid="org-menu-header-subtitle"
            >
              {{ headerSubtitle }}
            </q-item-label>
          </q-item-section>
        </q-item>

        <!-- Quiet Credit Balance & Storage Usage (on-demand only, no progress bars) -->
        <template v-if="activeOrg">
          <q-separator />
          <div class="org-menu-wallet-section q-px-md q-py-sm" data-testid="org-menu-wallet-section">
            <div class="row items-center justify-between no-wrap q-py-xs">
              <span class="text-caption org-menu-muted-label">
                {{ $t("orgMenuCreditsLabel") }}
              </span>
              <span
                class="text-body2 text-weight-semibold tabular-nums"
                data-testid="org-menu-credit-balance"
              >
                {{ formattedBalance }}
              </span>
            </div>

            <div class="row items-center justify-between no-wrap q-py-xs">
              <span class="text-caption org-menu-muted-label">
                {{ $t("orgMenuStorageLabel") }}
              </span>
              <span
                class="text-caption text-weight-medium tabular-nums"
                data-testid="org-menu-storage-usage"
              >
                {{ formattedStorageUsage }}
              </span>
            </div>

            <div
              class="row items-center justify-between no-wrap q-pt-xs"
              data-testid="org-menu-auto-reload-row"
            >
              <span class="text-caption org-menu-muted-label" data-testid="org-menu-auto-reload-status">
                {{ autoReloadSummaryText }}
              </span>
              <q-btn
                flat
                dense
                no-caps
                size="sm"
                color="primary"
                class="org-menu-topup-btn q-px-xs"
                :label="$t('orgMenuTopUpBtn')"
                data-testid="org-menu-topup-btn"
                v-close-popup
                @click="onOpenTopUp"
              />
            </div>
          </div>
        </template>

        <q-separator />

        <!-- Primary Navigation -->
        <q-item
          v-for="link in primaryLinks"
          :key="link.text"
          v-ripple
          clickable
          v-close-popup
          :to="link.to"
          exact
        >
          <q-item-section avatar class="org-menu-icon-col">
            <q-icon color="grey-7" size="18px" :name="link.icon" />
          </q-item-section>
          <q-item-section>
            <q-item-label>{{ $t(link.text) }}</q-item-label>
          </q-item-section>
        </q-item>

        <q-item
          v-if="glossaryDrawerEnabled"
          v-ripple
          clickable
          v-close-popup
          data-testid="org-menu-glossary-item"
          @click="$emit('open-glossary')"
        >
          <q-item-section avatar class="org-menu-icon-col">
            <q-icon color="grey-7" size="18px" name="menu_book" />
          </q-item-section>
          <q-item-section>
            <q-item-label>{{ $t("glossaryDrawer.menuLabel") }}</q-item-label>
          </q-item-section>
        </q-item>

        <q-item
          v-for="link in secondaryLinks"
          :key="link.text"
          v-ripple
          clickable
          v-close-popup
          :to="link.to"
          :href="link.href"
          :target="link.href ? '_blank' : undefined"
          :rel="link.href ? 'noopener' : undefined"
          exact
        >
          <q-item-section avatar class="org-menu-icon-col">
            <q-icon color="grey-7" size="18px" :name="link.icon" />
          </q-item-section>
          <q-item-section>
            <q-item-label>{{ $t(link.text) }}</q-item-label>
          </q-item-section>
        </q-item>

        <q-separator />

        <!-- Sign out -->
        <q-item
          v-ripple
          clickable
          v-close-popup
          data-testid="org-menu-logout-item"
          @click="$emit('logout')"
        >
          <q-item-section avatar class="org-menu-icon-col">
            <q-icon color="grey-7" size="18px" name="exit_to_app" />
          </q-item-section>
          <q-item-section>
            <q-item-label>{{ $t("Logout") }}</q-item-label>
          </q-item-section>
        </q-item>

        <template v-if="footerLinks.length">
          <q-separator />
          <div class="q-px-md q-py-xs org-menu-footer">
            <div class="row items-center q-gutter-x-sm q-gutter-y-xs">
              <template v-for="button in footerLinks" :key="button.text">
                <router-link
                  v-if="button.to"
                  :to="button.to"
                  class="org-menu-footer-link"
                  @click="menuOpen = false"
                >
                  {{ $t(button.text) }}
                </router-link>
                <a
                  v-else
                  class="org-menu-footer-link"
                  :href="button.href"
                  target="_blank"
                  rel="noopener"
                >
                  {{ $t(button.text) }}
                </a>
              </template>
            </div>
          </div>
        </template>
      </q-list>
    </q-menu>
  </q-btn>
</template>

<script>
import {
  extractAutoReloadPreference,
  extractOrgWalletSummary,
  formatCredits,
  formatStorageUsage
} from "@/utils/creditWallet";
import { logger } from "@/utils/logger";

export default {
  name: "OrgAccountMenu",
  props: {
    currentOrg: {
      type: Object,
      default: null
    },
    currentUser: {
      type: Object,
      default: null
    },
    userEmail: {
      type: String,
      default: ""
    },
    isDarkMode: {
      type: Boolean,
      default: false
    },
    glossaryDrawerEnabled: {
      type: Boolean,
      default: false
    },
    primaryLinks: {
      type: Array,
      default: () => []
    },
    secondaryLinks: {
      type: Array,
      default: () => []
    },
    footerLinks: {
      type: Array,
      default: () => []
    }
  },
  emits: ["open-topup", "open-glossary", "logout"],
  data() {
    return {
      menuOpen: false
    };
  },
  computed: {
    activeOrg() {
      return this.currentOrg || null;
    },
    walletSummary() {
      return extractOrgWalletSummary(this.activeOrg);
    },
    autoReloadPref() {
      return extractAutoReloadPreference(this.activeOrg);
    },
    currentLocale() {
      return (this.$i18n && this.$i18n.locale) || "en-us";
    },
    headerTitle() {
      if (this.activeOrg && this.activeOrg.name) {
        return this.activeOrg.name;
      }
      if (this.currentUser && this.currentUser.displayName) {
        return this.currentUser.displayName;
      }
      return this.userEmail || this.$t("Account");
    },
    headerSubtitle() {
      if (this.activeOrg && this.activeOrg.name) {
        return this.userEmail || (this.currentUser && this.currentUser.email) || "";
      }
      return "";
    },
    formattedBalance() {
      return `${formatCredits(this.walletSummary.balanceCredits, this.currentLocale)} ${this.$t("orgMenuCreditsUnit")}`;
    },
    formattedStorageUsage() {
      return formatStorageUsage(
        this.walletSummary.storageBytes,
        this.walletSummary.storageQuotaBytes
      );
    },
    autoReloadSummaryText() {
      if (this.autoReloadPref.enabled) {
        return this.$t("orgMenuAutoReloadOn", { amount: `$${this.autoReloadPref.packageUsd}` });
      }
      return this.$t("orgMenuAutoReloadOff");
    }
  },
  methods: {
    onOpenTopUp() {
      logger.info("Opened credit top-up modal from organization menu", {
        action: "org_menu.open_topup",
        orgId: this.activeOrg ? this.activeOrg.id : null
      });
      this.$emit("open-topup");
    }
  }
};
</script>

<style lang="scss" scoped>
.org-account-menu-list {
  min-width: 268px;
  max-width: 312px;
}

.org-menu-wallet-section {
  background: var(--le-surface-muted, #f8fafc);
}

.org-menu-muted-label {
  color: var(--le-text-muted, #64748b);
}

.org-menu-icon-col {
  min-width: 32px;
}

.org-menu-topup-btn {
  font-weight: 600;
}

.tabular-nums {
  font-variant-numeric: tabular-nums;
}

.org-menu-footer-link {
  color: var(--le-text-muted, #64748b);
  text-decoration: none;
  font-size: 0.72rem;
  font-weight: 500;

  &:hover {
    color: var(--le-primary, #0f766e);
  }
}
</style>
