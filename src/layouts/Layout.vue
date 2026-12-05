<template>
  <q-layout
    view="hHh lpR fFf"
    :class="{ 'le-layout-zen': zenDesignEnabled, 'is-dark': isDarkMode }"
  >
    <q-header
      :elevated="!zenDesignEnabled"
      :class="
        zenDesignEnabled
          ? [
              'le-header-glass',
              'q-py-none',
              'print-hide',
              isDarkMode ? 'le-header-glass--dark' : 'le-header-glass--light',
            ]
          : ['bg-white', 'text-grey-8', 'q-py-none', 'print-hide']
      "
      data-testid="app-header"
    >
      <q-toolbar>
        <div
          v-if="$q.screen.gt.xs && orgName"
          class="text-h6 ellipsis org-name"
          :title="orgName"
        >
          {{ orgName }}
          <q-tooltip v-if="orgName">{{ orgName }}</q-tooltip>
        </div>
        <q-btn
          flat
          no-caps
          no-wrap
          class="q-ml-sm"
          v-if="$q.screen.gt.xs"
          clickable
          :to="loggedIn ? '/orgs' : '/'"
        >
          <span class="text-weight-bold text-grey-9 q-mr-sm header-org-identity">Collective Change</span>
          <span class="text-grey-5 q-mr-sm header-org-separator" aria-hidden="true">·</span>
          <span
            class="header-brand-lockup row items-center no-wrap"
            data-testid="header-brand-lockup"
          >
            <img
              :src="headerLockupSrc"
              alt="Longecho"
              class="header-brand-lockup-img vertical-middle"
              data-testid="header-brand-lockup-img"
            />
          </span>
          <q-toolbar-title shrink class="text-weight-bold text-primary sr-only"
            >Longecho</q-toolbar-title
          >
        </q-btn>
        <q-btn-dropdown
          v-if="currentOrg"
          dense
          flat
          :label="$t(currentLinkGroup)"
        >
          <q-list>
            <div v-for="(linkGroup, key) in visibleLinkGroups" v-bind:key="key">
              <q-separator class="q-my-xs" />
              <q-item class="q-py-none">
                <q-item-section avatar class="q-py-none">
                  <q-icon
                    color="grey"
                    :name="linkGroup.icon"
                    :class="linkGroup.icon_class"
                  />
                </q-item-section>
                <q-item-section class="q-py-none">
                  <q-item-label>{{ linkGroup.text }}</q-item-label>
                </q-item-section>
              </q-item>
              <q-btn-group flat unelevated>
                <q-btn
                  v-for="link in linkGroup.links"
                  :key="link.text"
                  v-ripple
                  clickable
                  no-caps
                  v-close-popup
                  :to="link.to"
                >
                  <q-item-section>
                    <q-item-section avatar>
                      <q-icon
                        color="grey"
                        :name="link.icon"
                        :class="link.icon_class"
                      />
                    </q-item-section>
                    <q-item-section>
                      <q-item-label>{{ link.text }}</q-item-label>
                    </q-item-section>
                  </q-item-section>
                </q-btn>
              </q-btn-group>
            </div>
          </q-list>
        </q-btn-dropdown>

        <q-tabs
          v-if="loggedIn && $q.screen.gt.xs && visibleLinkGroups[currentLinkGroup]"
          align="left"
          active-color="primary"
          indicator-color="primary"
          no-caps
        >
          <q-route-tab
            v-for="link in visibleLinkGroups[currentLinkGroup].links"
            :key="link.text"
            :to="link.to"
            :label="link.text"
          />
        </q-tabs>

        <q-space />

        <div class="q-gutter-sm row items-center no-wrap">
          <unread-messages v-if="loggedIn" />
          <q-btn
            v-if="loggedIn"
            round
            dense
            flat
            :color="isDarkMode ? 'grey-3' : 'grey-8'"
            icon="notifications"
          >
            <!-- <q-badge color="red" text-color="white" floating>0</q-badge> -->
            <q-tooltip>{{ $t("Notifications") }}</q-tooltip>
          </q-btn>

          <q-btn
            v-if="!loggedIn && $route.path !== '/auth'"
            to="/auth"
            flat
            no-caps
            :label="$t('Login')"
          />
          <q-btn
            round
            dense
            flat
            :color="isDarkMode ? 'amber-4' : 'grey-8'"
            :icon="isDarkMode ? 'light_mode' : 'dark_mode'"
            data-testid="header-theme-toggle-btn"
            :aria-label="themeToggleLabel"
            :aria-pressed="String(isDarkMode)"
            @click="onToggleTheme('header_button')"
          >
            <q-tooltip>{{ themeToggleLabel }}</q-tooltip>
          </q-btn>
          <q-btn
            v-if="glossaryDrawerEnabled"
            round
            dense
            flat
            :color="isDarkMode ? 'grey-3' : 'grey-8'"
            icon="help_outline"
            data-testid="header-glossary-btn"
            :aria-label="$t('glossaryDrawer.toggleAria')"
            :aria-expanded="String(glossaryDrawerOpen)"
            @click="toggleGlossaryDrawer('header_button')"
          >
            <q-tooltip>{{ $t("glossaryDrawer.tooltip") }}</q-tooltip>
          </q-btn>
          <org-account-menu
            v-if="loggedIn && orgCreditMenuEnabled"
            :current-org="currentOrg"
            :current-user="currentUser"
            :user-email="currentUserEmail"
            :is-dark-mode="isDarkMode"
            :glossary-drawer-enabled="glossaryDrawerEnabled"
            :primary-links="links1"
            :secondary-links="visibleDrawerLinks2"
            :footer-links="buttons1"
            @open-topup="openCreditTopUpModal"
            @open-glossary="openGlossaryFromMenu"
            @logout="logoutUser"
          />
          <q-btn
            v-else
            flat
            round
            dense
            :color="isDarkMode ? 'grey-3' : 'grey-8'"
            :icon="loggedIn ? 'account_circle' : 'menu'"
            @click="rightDrawerOpen = !rightDrawerOpen"
          >
            <q-tooltip>{{ loggedIn ? $t("Account") : $t("Menu") }}</q-tooltip>
          </q-btn>

          <q-select
            v-if="!(loggedIn && $q.screen.xs)"
            v-model="lang"
            :options="langOptions"
            dense
            borderless
            emit-value
            map-options
            options-dense
            style="min-width: 100px"
          >
            <template v-slot:prepend>
              <q-icon name="language" />
            </template>
          </q-select>
        </div>
      </q-toolbar>
    </q-header>

    <q-drawer
      side="right"
      v-model="rightDrawerOpen"
      bordered
      :class="['print-hide', zenDesignEnabled ? 'le-drawer-surface' : 'bg-grey-2']"
      :width="240"
    >
      <q-scroll-area class="fit">
        <q-list padding>
          <template v-if="loggedIn">
            <q-item
              v-for="link in links1"
              :key="link.text"
              v-ripple
              clickable
              :to="link.to"
              exact
            >
              <q-item-section avatar>
                <q-icon color="grey" :name="link.icon" :class="link.icon_class" />
              </q-item-section>
              <q-item-section>
                <q-item-label>{{ $t(link.text) }}</q-item-label>
              </q-item-section>
            </q-item>

            <q-separator class="q-my-md" />
          </template>

          <q-item
            v-if="glossaryDrawerEnabled"
            v-ripple
            clickable
            data-testid="mobile-glossary-item"
            @click="openGlossaryFromMenu"
          >
            <q-item-section avatar>
              <q-icon color="grey" name="menu_book" />
            </q-item-section>
            <q-item-section>
              <q-item-label>{{ $t("glossaryDrawer.menuLabel") }}</q-item-label>
              <q-item-label caption>{{ $t("glossaryDrawer.menuCaption") }}</q-item-label>
            </q-item-section>
          </q-item>

          <q-item
            v-for="link in visibleDrawerLinks2"
            :key="link.text"
            v-ripple
            clickable
            :to="link.to"
            :href="link.href"
            :target="link.href ? '_blank' : undefined"
            exact
          >
            <q-item-section avatar>
              <q-icon color="grey" :name="link.icon" />
            </q-item-section>
            <q-item-section>
              <q-item-label>{{ $t(link.text) }}</q-item-label>
            </q-item-section>
          </q-item>

          <template v-if="loggedIn">
            <q-item
              v-for="link in links3"
              :key="link.text"
              v-ripple
              clickable
              v-on:click="logoutUser"
            >
              <q-item-section avatar>
                <q-icon color="grey" :name="link.icon" />
              </q-item-section>
              <q-item-section>
                <q-item-label>{{ $t(link.text) }}</q-item-label>
              </q-item-section>
            </q-item>
          </template>

          <q-item v-if="$q.screen.xs">
            <q-item-section avatar>
              <q-icon color="grey" name="language" />
            </q-item-section>
            <q-item-section>
              <q-select
                v-model="lang"
                :options="langOptions"
                dense
                borderless
                emit-value
                map-options
                options-dense
              />
            </q-item-section>
          </q-item>

          <q-separator class="q-mt-md q-mb-lg" />

          <div class="q-px-md text-grey-9">
            <div class="row items-center q-gutter-x-sm q-gutter-y-xs">
              <template v-for="button in buttons1" :key="button.text">
                <router-link
                  v-if="button.to"
                  :to="button.to"
                  class="drawer-footer-link"
                  >{{ $t(button.text) }}</router-link
                >
                <a
                  v-else
                  class="drawer-footer-link"
                  :href="button.href"
                  target="_blank"
                  rel="noopener"
                  >{{ $t(button.text) }}</a
                >
              </template>
            </div>
          </div>
          <!-- <div v-if="loggedIn" class="q-py-md q-px-md text-grey-9">
            <div class="row items-center q-gutter-x-sm q-gutter-y-xs">User id: {{ userId }}</div>
          </div>-->
        </q-list>
      </q-scroll-area>
    </q-drawer>

    <q-page-container>
      <router-view />
    </q-page-container>

    <glossary-drawer
      v-if="glossaryDrawerEnabled"
      v-model="glossaryDrawerOpen"
    />

    <credit-top-up-modal
      v-if="loggedIn && orgCreditMenuEnabled"
      v-model="creditTopUpModalOpen"
      :org="currentOrg"
    />
  </q-layout>
</template>

<script>
import { pickState, pickActions } from "@/store/pinia-helpers";
import { useAuthStore } from "@/store/store-auth";
import { useUsersStore } from "@/store/store-users";
import { useModelStore } from "@/store/store-model";
import { useOrgsStore } from "@/store/store-orgs";
import { useAdHocDocsStore } from "@/store/store-adHocDocs";
import { useActionsStore } from "@/store/store-actions";
import { useTensionsStore } from "@/store/store-tensions";
import { openURL } from "quasar";
import { firebaseApp, firebaseDb, firebaseAuth } from "@/boot/firebase";
import UnreadMessages from "@/components/Chats/UnreadMessages.vue";
import GlossaryDrawer from "@/components/Help/GlossaryDrawer.vue";
import OrgAccountMenu from "@/components/Billing/OrgAccountMenu.vue";
import CreditTopUpModal from "@/components/Billing/CreditTopUpModal.vue";
import { FEEDBACK_URL } from "@/utils/util-links";
import { isFeatureEnabled } from "@/utils/featureFlags";
import { ORG_CREDIT_BALANCE_MENU_FLAG } from "@/utils/creditWallet";
import { isGlossaryToggleEvent, isDrawerEscapeEvent } from "@/utils/glossaryShortcuts";
import { toggleThemeMode } from "@/utils/themeManager";
import { logger } from "@/utils/logger";
//import { version } from "../../package.json";

export default {
  name: "MyLayout",
  components: {
    "unread-messages": UnreadMessages,
    "glossary-drawer": GlossaryDrawer,
    "org-account-menu": OrgAccountMenu,
    "credit-top-up-modal": CreditTopUpModal,
  },
  data() {
    return {
      //packageJsonBuildNumber: buildNumber,
      envPromptToReloadNumber: import.meta.env.promptToReloadNumber,
      lang: this.$i18n.locale,
      langOptions: [
        { value: "en-us", label: "English" },
        { value: "zh-tw", label: "繁體中文" },
        { value: "zh-cn", label: "简体中文" },
        { value: "es", label: "Español" },
        { value: "ja", label: "日本語" },
      ],

      rightDrawerOpen: false, //this.$q.platform.is.desktop,
      glossaryDrawerOpen: false,
      creditTopUpModalOpen: false,
      localThemeMode: null,

      links1: [{ icon: "home", text: "Home", to: "/orgs" }],
      links2: [
        { icon: "settings", text: "Settings", to: "/settings" },
        { icon: "help", text: "Help", to: "/settings/help" },
        { icon: "contact_support", text: "Contact us", to: "/settings/help#contact" },
        { icon: "feedback", text: "SendFeedback", href: FEEDBACK_URL },
      ],
      links3: [{ icon: "exit_to_app", text: "Logout", onclick: "logoutUser" }],
      buttons1: [
        { text: "About", to: "/about" },
        { text: "Documentation", href: "https://github.com/collective-change/mipa#readme" },
        { text: "Terms", to: "/terms" },
        { text: "Privacy", to: "/privacy" },
        { text: "Complaints", to: "/complaints" },
        { text: "Source code", href: "https://github.com/collective-change/mipa" },
      ],
    };
  },
  computed: {
    ...pickState(useAuthStore, ["loggedIn", "userId", "user"]),
    ...pickState(useUsersStore, ["currentUser"]),
    ...pickState(useModelStore, ["currentModel"]),
    ...pickState(useOrgsStore, ["orgs", "currentOrg"]),
    ...pickState(useAdHocDocsStore, ["exchangeRates", "appSummary"]),

    visibleDrawerLinks2() {
      if (this.loggedIn) return this.links2;
      return this.links2.filter((link) => link.to !== "/settings");
    },

    glossaryDrawerEnabled() {
      return isFeatureEnabled("inlineGlossaryDrawer", {
        orgId: this.currentOrg ? this.currentOrg.id : null,
        userId: this.userId || null,
      });
    },

    orgCreditMenuEnabled() {
      return isFeatureEnabled(ORG_CREDIT_BALANCE_MENU_FLAG, {
        orgId: this.currentOrg ? this.currentOrg.id : null,
        userId: this.userId || null,
      });
    },

    currentUserEmail() {
      return (
        (this.user && this.user.email) ||
        (this.currentUser && this.currentUser.email) ||
        ""
      );
    },

    zenDesignEnabled() {
      return isFeatureEnabled("globalDesignSystemZen", {
        orgId: this.currentOrg ? this.currentOrg.id : null,
        userId: this.userId || null,
      });
    },

    isDarkMode() {
      if (this.localThemeMode !== null) {
        return this.localThemeMode === "dark";
      }
      return Boolean(this.$q && this.$q.dark && this.$q.dark.isActive);
    },

    headerLockupSrc() {
      return this.isDarkMode
        ? "/longecho/longecho-lockup-horizontal-inverted.svg"
        : "/longecho/longecho-lockup-horizontal.svg";
    },

    themeToggleLabel() {
      return this.isDarkMode ? this.$t("themeToggleLight") : this.$t("themeToggleDark");
    },

    currentRoute() {
      return this.$route.path;
    },

    orgId() {
      return this.currentOrg ? this.currentOrg.id : "unknownOrgId";
    },

    orgName() {
      return this.currentOrg ? this.currentOrg.name : "";
    },

    orgGoal() {
      return this.currentOrg ? this.currentOrg.goal : "";
    },

    orgNameSlug() {
      return this.currentOrg ? this.currentOrg.nameSlug : "unknownOrgNameSlug";
    },

    modelId() {
      return this.currentModel ? this.currentModel.id : this.orgId;
    },

    linkGroups() {
      return {
        home: {
          text: this.$t("Home"),
          icon: "home",
          links: [
            { text: this.$t("My dashboard"), to: "/orgs", disable: false },
            { text: this.$t("To do"), to: "/todo", disable: true },
          ],
        },
        model: {
          text: this.$t("ModelVerb"),
          icon: "share",
          icon_class: "rotate-90",
          links: [
            {
              text: this.$t("ModelNoun"),
              to: `/org/${this.orgNameSlug}/model/${this.orgId}/${this.modelId}`,
              disable: false,
            },
            { text: this.$t("Units"), to: "/placeholder", disable: true },
            {
              text: this.$t("Bulk update"),
              to: `/org/${this.orgNameSlug}/model-bulk-update-nodes/${this.orgId}/${this.modelId}`,
            },
            { text: this.$t("Analysis"), to: "/placeholder", disable: true },
            {
              text: this.$t("Model templates"),
              to: "/placeholder",
              disable: true,
            },
          ],
        },
        ideate: {
          text: this.$t("Ideate"),
          icon: "wb_incandescent",
          icon_class: "flip-vertical",
          links: [
            {
              text: this.$t("Strategic analysis"),
              to: "/placeholder",
              disable: true,
            },
            {
              text: this.$t("Tensions"),
              icon: "bolt",
              to: {
                name: "tensions",
                params: { orgNameSlug: this.orgNameSlug, orgId: this.orgId },
              },
              disable: false,
            },
            {
              text: this.$t("Actions"),
              //to: `/org/${this.orgNameSlug}/actions/${this.orgId}`
              to: {
                name: "actions",
                params: { orgNameSlug: this.orgNameSlug, orgId: this.orgId },
              },
              disable: false,
            },
            {
              text: this.$t("Action templates"),
              to: "/placeholder",
              disable: true,
            },
          ],
        },
        prioritize: {
          text: this.$t("Prioritize"),
          icon: "poll",
          links: [
            { text: this.$t("Priorities"), to: "/placeholder", disable: true },
            {
              text: this.$t("Resource allocation"),
              to: "/placeholder",
              disable: true,
            },
            { text: this.$t("Roadmap"), to: "/placeholder", disable: true },
          ],
        },
        achieve: {
          text: this.$t("Achieve"),
          icon: "whatshot",
          links: [
            {
              text: this.$t("My current focus"),
              to: "/placeholder",
              disable: true,
            },
            {
              text: this.$t("My todo"),
              to: {
                name: "my-todo",
                params: { orgNameSlug: this.orgNameSlug, orgId: this.orgId },
              },
              disable: false,
            },
            { text: this.$t("Time log"), to: "/placeholder", disable: true },
            {
              text: this.$t("My team's work"),
              to: "/placeholder",
              disable: true,
            },
          ],
        },
        organization: {
          text: this.$t("Organization"),
          icon: "people",
          links: [
            {
              text: this.$t("Basic information"),
              to: "/organization/basic-info",
              disable: true,
            },
            {
              text: this.$t("Members"),
              to: {
                name: "members",
                params: { orgNameSlug: this.orgNameSlug, orgId: this.orgId },
              },
              disable: false,
            },
            {
              text: this.$t("AI"),
              to: {
                name: "ai-settings",
                params: { orgNameSlug: this.orgNameSlug, orgId: this.orgId },
              },
              disable: false,
            },
            {
              text: this.$t("Structure"),
              to: "/organizations/structure",
              disable: true,
            },
            {
              text: this.$t("Suppliers"),
              to: "/organization/suppliers",
              disable: true,
            },
            {
              text: this.$t("Purchases"),
              to: "/organization/purchases",
              disable: true,
            },
            {
              text: this.$t("Metrics"),
              to: "/organization/metrics",
              disable: true,
            },
            {
              text: this.$t("Frameworks"),
              to: "/organization/frameworks",
              disable: true,
            },
          ],
        },
      };
    },

    // Only links to pages that exist; sections with none are hidden.
    visibleLinkGroups() {
      const groups = {};
      for (const [key, group] of Object.entries(this.linkGroups)) {
        const links = group.links.filter((link) => !link.disable);
        if (links.length) groups[key] = { ...group, links };
      }
      return groups;
    },

    currentLinkGroup() {
      if (this.$route.path == "/" || this.$route.path == "/todo") {
        return "home";
      } else if (this.$route.path.includes("organization")) {
        return "organization";
      } else if (this.$route.path.includes("model")) {
        return "model";
      } else if (this.$route.path.includes("ideate")) {
        return "ideate";
      } else if (this.$route.path.includes("prioritize")) {
        return "prioritize";
      } else if (this.$route.path.includes("achieve")) {
        return "achieve";
      } else {
        return "home";
      }
    },
  },
  methods: {
    ...pickActions(useAuthStore, ["logoutUser"]),
    openURL,
    onItemClick() {
      console.log("Clicked on an Item");
      console.log("currentroute", this.$route);
    },
    bindPublicData() {
      // These docs require a signed-in user; listeners started while signed
      // out fail, so they are (re)bound whenever the user signs in.
      if (!this.loggedIn) return;
      const warn = (error) =>
        console.warn("Could not load shared data:", error.message);
      const adHocDocs = useAdHocDocsStore(this.$pinia);
      Promise.resolve(adHocDocs.bindAppSummary()).catch(warn);
      Promise.resolve(adHocDocs.bindExchangeRates()).catch(warn);
    },
    unbindPublicData() {
      const adHocDocs = useAdHocDocsStore(this.$pinia);
      adHocDocs.unbindAppSummary();
      adHocDocs.unbindExchangeRates();
    },
    bindMinimalOrgRelatedData(orgId) {
      return Promise.resolve(useOrgsStore(this.$pinia).bindCurrentOrg(orgId)).catch(() => null);
    },
    unbindAllOrgRelatedData() {
      useOrgsStore(this.$pinia).unbindCurrentOrg();
      useActionsStore(this.$pinia).unbindMatchingActions();
      useTensionsStore(this.$pinia).unbindTensions();
      useModelStore(this.$pinia).unbindCurrentModel();
      useModelStore(this.$pinia).unbindNodes();
      //useCalcResultsStore(this.$pinia).unbindBaseline();
    },
    toggleGlossaryDrawer(source = "button") {
      if (!this.glossaryDrawerEnabled) return;
      this.glossaryDrawerOpen = !this.glossaryDrawerOpen;
      if (this.glossaryDrawerOpen) {
        this.rightDrawerOpen = false;
      }
      logger.info("Glossary drawer toggled", {
        action: "glossary_drawer_toggle",
        open: this.glossaryDrawerOpen,
        source,
        route: this.$route?.path || null,
      });
    },
    openGlossaryFromMenu() {
      if (!this.glossaryDrawerEnabled) return;
      this.rightDrawerOpen = false;
      this.glossaryDrawerOpen = true;
      logger.info("Glossary drawer opened from menu", {
        action: "glossary_drawer_toggle",
        open: true,
        source: "mobile_menu",
        route: this.$route?.path || null,
      });
    },
    openCreditTopUpModal() {
      if (!this.orgCreditMenuEnabled || !this.currentOrg) return;
      this.rightDrawerOpen = false;
      this.creditTopUpModalOpen = true;
    },
    onToggleTheme(source = "header_button") {
      const nextMode = toggleThemeMode(this.$q, {
        currentIsDark: this.isDarkMode,
        source,
      });
      this.localThemeMode = nextMode;
    },
    onGlobalKeydown(event) {
      if (!this.glossaryDrawerEnabled) return;
      if (isGlossaryToggleEvent(event)) {
        event.preventDefault();
        this.toggleGlossaryDrawer("keyboard_shortcut");
      } else if (this.glossaryDrawerOpen && isDrawerEscapeEvent(event)) {
        event.preventDefault();
        this.glossaryDrawerOpen = false;
        logger.info("Glossary drawer closed", {
          action: "glossary_drawer_toggle",
          open: false,
          source: "escape_key",
          route: this.$route?.path || null,
        });
      }
    },
  },
  created() {
    this.bindPublicData();
    let orgId = this.$route.params.orgId;
    if (orgId && this.loggedIn) {
      this.bindMinimalOrgRelatedData(orgId);
    }

    (async () => {
      while (
        !firebaseAuth.currentUser // define the condition as you like
      )
        await new Promise((resolve) => setTimeout(resolve, 200));

      useUsersStore(this.$pinia).bindCurrentUser();
    })();
  },
  mounted() {
    const wanted = this.$q.cookies.has("locale")
      ? this.$q.cookies.get("locale")
      : this.$q.lang.getLocale();
    if (wanted) {
      const lower = wanted.toLowerCase();
      if (lower.startsWith("zh-cn") || lower.startsWith("zh-sg")) {
        this.lang = "zh-cn";
      } else if (lower.startsWith("zh")) {
        this.lang = "zh-tw";
      } else if (lower.startsWith("es")) {
        this.lang = "es";
      } else if (lower.startsWith("ja")) {
        this.lang = "ja";
      } else {
        this.lang = "en-us";
      }
    } else {
      this.lang = "en-us";
    }
    window.addEventListener("keydown", this.onGlobalKeydown);
  },
  beforeUnmount() {
    window.removeEventListener("keydown", this.onGlobalKeydown);
    this.unbindAllOrgRelatedData();
    this.unbindPublicData();
    useUsersStore(this.$pinia).unbindCurrentUser();
  },
  watch: {
    "$q.dark.isActive"(val) {
      if (typeof val === "boolean") {
        this.localThemeMode = val ? "dark" : "light";
      }
    },
    loggedIn(isLoggedIn) {
      if (isLoggedIn) {
        this.bindPublicData();
        const orgId = this.$route?.params?.orgId;
        if (orgId) {
          this.bindMinimalOrgRelatedData(orgId);
        }
      }
    },

    $route(newRoute, oldRoute) {
      let newOrgId = "orgId" in newRoute.params ? newRoute.params.orgId : "";
      let oldOrgId = "orgId" in oldRoute.params ? oldRoute.params.orgId : "";

      if (newOrgId != oldOrgId && newOrgId !== "" && this.loggedIn) {
        this.bindMinimalOrgRelatedData(newOrgId);
      }
      if (newOrgId == "") {
        this.unbindAllOrgRelatedData();
      }
    },

    lang(lang) {
      this.$i18n.locale = lang;
      // Quasar's own texts (table pagination, date pickers...)
      let quasarPromise;
      switch (lang) {
        case "zh-tw":
          quasarPromise = import("quasar/lang/zh-TW.js");
          break;
        case "zh-cn":
          quasarPromise = import("quasar/lang/zh-CN.js");
          break;
        case "es":
          quasarPromise = import("quasar/lang/es.js");
          break;
        case "ja":
          quasarPromise = import("quasar/lang/ja.js");
          break;
        default:
          quasarPromise = import("quasar/lang/en-US.js");
          break;
      }
      quasarPromise.then((pack) => this.$q.lang.set(pack.default));
      this.$q.cookies.set("locale", lang, {
        sameSite: "None",
        secure: true,
        expires: 36525,
      });
      document.title = this.$t("appTitle");
    },

    appSummary: function (newSummary, oldSummary) {
      //"promptToReloadNumber" is read from .env file; if it's smaller than the one from appSummary
      //in Firestore, then the running code is old and the page should be refreshed.
      /*console.log(
        "promptToReloadNumber from app: " +
          import.meta.env.promptToReloadNumber +
          "; from db: " +
          newSummary.promptToReloadNumber
      );*/
      if (
        newSummary.promptToReloadNumber &&
        newSummary.promptToReloadNumber > import.meta.env.promptToReloadNumber
      ) {
        if ("serviceWorker" in navigator) {
          navigator.serviceWorker
            .getRegistrations()
            .then(function (registrations) {
              for (let registration of registrations) {
                registration.update();
              }
            });
        }
      }
    },

    currentOrg(newCurrentOrg, oldCurrentOrg) {
      if (newCurrentOrg) {
        const newLen = Array.isArray(newCurrentOrg.users) ? newCurrentOrg.users.length : 0;
        const oldLen = Array.isArray(oldCurrentOrg?.users) ? oldCurrentOrg.users.length : -1;
        if (
          oldCurrentOrg == null ||
          newCurrentOrg.id !== oldCurrentOrg.id ||
          newLen !== oldLen
        ) {
          useUsersStore(this.$pinia).bindCurrentOrgUsers(newCurrentOrg.id);
        }
      }
    },
  },
};
</script>

<style lang="scss">
.q-toolbar {
  min-height: 52px;
}

.le-header-glass {
  background: var(--le-glass-bg, rgba(255, 255, 255, 0.78)) !important;
  backdrop-filter: blur(var(--le-glass-blur, 14px)) saturate(var(--le-glass-saturate, 160%));
  -webkit-backdrop-filter: blur(var(--le-glass-blur, 14px)) saturate(var(--le-glass-saturate, 160%));
  border-bottom: 1px solid var(--le-glass-border, rgba(15, 23, 42, 0.08));
  color: var(--le-text-primary, #0f172a);
  box-shadow: var(--le-shadow-xs, 0 1px 2px rgba(15, 23, 42, 0.04));
  transition: background-color 0.22s ease, border-color 0.22s ease, color 0.22s ease;

  .header-org-identity {
    color: var(--le-text-primary, #0f172a);
    letter-spacing: -0.015em;
  }

  .header-org-separator {
    color: var(--le-text-muted, #64748b);
  }

  .org-name {
    color: var(--le-text-primary, #0f172a);
    font-weight: 600;
    letter-spacing: -0.015em;
  }

  .q-tab {
    font-weight: 500;
    letter-spacing: -0.01em;
    border-radius: 8px;
  }
}

.header-brand-lockup {
  display: inline-flex;
  align-items: center;
}

.header-brand-lockup-img {
  height: 32px;
  width: auto;
  max-width: 140px;
  border-radius: 6px;
  display: block;
  object-fit: contain;
}

.le-drawer-surface {
  background: var(--le-surface-muted, #f1f5f9) !important;
  color: var(--le-text-primary, #0f172a);
  border-left: 1px solid var(--le-border-subtle, rgba(15, 23, 42, 0.09));
}

.q-btn-dropdown {
  .q-router-link--exact-active {
    color: var(--le-primary, #4682b4) !important;
    font-weight: 600;
  }
}

.drawer-footer-link {
  color: inherit;
  text-decoration: none;
  font-weight: 500;
  font-size: 0.75rem;
  transition: color 0.16s ease;

  &:hover {
    color: var(--le-primary, #4682b4);
  }
}
.org-name {
  max-width: 240px;
}
@media (min-width: 768px) {
  .org-name {
    max-width: 340px;
  }
}
@media (min-width: 1024px) {
  .org-name {
    max-width: 480px;
  }
}
@media (min-width: 1440px) {
  .org-name {
    max-width: 560px;
  }
}
</style>
