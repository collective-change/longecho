import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount } from "@vue/test-utils";
import * as All from "quasar";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import messages from "@/i18n";
import enUs from "@/i18n/en-us";
import zhTw from "@/i18n/zh-tw";
import GlossaryDrawer from "@/components/Help/GlossaryDrawer.vue";
import Layout from "@/layouts/Layout.vue";
import {
  GLOSSARY_CATEGORIES,
  GLOSSARY_TERMS,
  SHORTCUT_ITEMS,
  isEditableTarget,
  isGlossaryToggleEvent,
  isDrawerEscapeEvent,
  isDrawerSearchFocusEvent,
  filterGlossaryTerms,
  filterShortcuts
} from "@/utils/glossaryShortcuts";
import { initFeatureFlags, resetFeatureFlags, FLAG_DEFINITIONS } from "@/utils/featureFlags";
import { useAuthStore } from "@/store/store-auth";
import { useUsersStore } from "@/store/store-users";
import { useOrgsStore } from "@/store/store-orgs";
import { useModelStore } from "@/store/store-model";
import { useActionsStore } from "@/store/store-actions";
import { useTensionsStore } from "@/store/store-tensions";
import { useAdHocDocsStore } from "@/store/store-adHocDocs";
import { useChatsStore } from "@/store/store-chats";

const { Quasar } = All;
const quasarComponents = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

function resolveMessage(pack, dottedKey) {
  return dottedKey.split(".").reduce((acc, part) => (acc ? acc[part] : undefined), pack);
}

const drawerStubs = {
  "q-dialog": {
    props: ["modelValue", "position", "fullHeight"],
    emits: ["update:modelValue"],
    template: "<div v-if='modelValue' class='q-dialog-stub'><slot /></div>"
  },
  "q-card": { template: "<div v-bind='$attrs'><slot /></div>" },
  "q-card-section": { template: "<div v-bind='$attrs'><slot /></div>" },
  "q-tabs": {
    props: ["modelValue"],
    emits: ["update:modelValue"],
    template: "<div><slot /></div>"
  },
  "q-tab": {
    props: ["name", "label", "icon"],
    template: "<button type='button' v-bind='$attrs' @click='$parent.$emit(\"update:modelValue\", name)'><slot /></button>"
  },
  "q-input": {
    inheritAttrs: false,
    props: ["modelValue", "placeholder"],
    emits: ["update:modelValue"],
    methods: {
      focus() {
        this.$refs.nativeInput?.focus();
      }
    },
    template:
      "<div><slot name='prepend' /><input ref='nativeInput' v-bind='$attrs' :value='modelValue' :placeholder='placeholder' @input='$emit(\"update:modelValue\", $event.target.value)' /><slot name='append' /></div>"
  },
  "q-btn": {
    props: ["label", "icon", "to"],
    emits: ["click"],
    template: "<button type='button' v-bind='$attrs' @click='$emit(\"click\", $event)'>{{ label }}<slot /></button>"
  },
  "q-icon": { props: ["name"], template: "<i :data-icon='name'></i>" },
  "q-badge": { template: "<span><slot /></span>" },
  "q-list": { template: "<div><slot /></div>" },
  "q-item": { template: "<div v-bind='$attrs'><slot /></div>" },
  "q-item-section": { template: "<div><slot /></div>" },
  "q-item-label": { template: "<div><slot /></div>" }
};

function mountDrawer(props = { modelValue: true }, locale = "en-us") {
  const i18n = createI18n({
    legacy: true,
    locale,
    fallbackLocale: "en-us",
    messages
  });

  return mount(GlossaryDrawer, {
    props,
    attachTo: document.body,
    global: {
      plugins: [i18n],
      stubs: drawerStubs
    }
  });
}

function mountLayout({
  locale = "en-us",
  loggedIn = true,
  isXs = false,
  org = { id: "org-1", name: "Test Org", nameSlug: "test-org" }
} = {}) {
  const store = createPinia();
  setActivePinia(store);

  useAuthStore(store).$patch({ loggedIn, userId: loggedIn ? "user-1" : null });
  Object.assign(useUsersStore(store), {
    bindCurrentUser: () => Promise.resolve(),
    unbindCurrentUser: () => {},
    bindCurrentOrgUsers: () => Promise.resolve()
  });
  useOrgsStore(store).$patch({ currentOrg: org, orgs: org ? [org] : [] });
  Object.assign(useOrgsStore(store), {
    bindCurrentOrg: () => Promise.resolve(),
    unbindCurrentOrg: () => {}
  });
  useModelStore(store).$patch({ currentModel: { id: "model-1", name: "Baseline" }, nodes: [] });
  Object.assign(useModelStore(store), {
    unbindCurrentModel: () => {},
    unbindNodes: () => {}
  });
  Object.assign(useActionsStore(store), { unbindMatchingActions: () => {} });
  Object.assign(useTensionsStore(store), { unbindTensions: () => {} });
  useAdHocDocsStore(store).$patch({ appSummary: {}, exchangeRates: {} });
  Object.assign(useAdHocDocsStore(store), {
    bindAppSummary: () => Promise.resolve(),
    bindExchangeRates: () => Promise.resolve(),
    unbindAppSummary: () => {},
    unbindExchangeRates: () => {}
  });
  useChatsStore(store).$patch({ unreadChats: [] });
  Object.assign(useChatsStore(store), { bindUnreadChats: () => Promise.resolve() });

  return mount(Layout, {
    attachTo: document.body,
    global: {
      plugins: [
        [Quasar, { components: quasarComponents }],
        store,
        createI18n({ legacy: true, locale, fallbackLocale: "en-us", messages })
      ],
      mocks: {
        $q: {
          screen: {
            xs: isXs,
            gt: { xs: !isXs, sm: !isXs, md: !isXs },
            lt: { md: isXs, sm: isXs },
            width: isXs ? 375 : 1440,
            height: isXs ? 812 : 900
          },
          dark: { isActive: false },
          cookies: {
            has: () => true,
            get: () => locale,
            set: () => {}
          },
          lang: {
            getLocale: () => (locale === "zh-tw" ? "zh-TW" : "en-US"),
            set: () => {}
          }
        },
        $route: {
          path: "/org/test-org/model/org-1/model-1",
          params: { orgNameSlug: "test-org", orgId: "org-1", modelId: "model-1" }
        }
      },
      stubs: {
        "router-link": { template: "<a><slot /></a>" },
        "router-view": { template: "<div class='router-view'><slot /></div>" },
        "unread-messages": true,
        "glossary-drawer": drawerStubs["q-dialog"]
          ? {
              props: ["modelValue"],
              emits: ["update:modelValue"],
              template:
                "<div v-if='modelValue' data-testid='glossary-drawer-stub'></div>"
            }
          : true
      }
    }
  });
}

describe("glossaryShortcuts utility helpers", () => {
  it("detects editable targets and ignores non-editable elements", () => {
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const select = document.createElement("select");
    const contentEditableDiv = document.createElement("div");
    contentEditableDiv.setAttribute("contenteditable", "true");
    const nestedSpan = document.createElement("span");
    contentEditableDiv.appendChild(nestedSpan);
    const roleTextbox = document.createElement("div");
    roleTextbox.setAttribute("role", "textbox");
    const normalDiv = document.createElement("div");
    const button = document.createElement("button");

    expect(isEditableTarget(input)).toBe(true);
    expect(isEditableTarget(textarea)).toBe(true);
    expect(isEditableTarget(select)).toBe(true);
    expect(isEditableTarget(contentEditableDiv)).toBe(true);
    expect(isEditableTarget(nestedSpan)).toBe(true);
    expect(isEditableTarget(roleTextbox)).toBe(true);

    expect(isEditableTarget(normalDiv)).toBe(false);
    expect(isEditableTarget(button)).toBe(false);
    expect(isEditableTarget(document.body)).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget(undefined)).toBe(false);
  });

  it("matches '?' toggle events only when unmodified and outside editable targets", () => {
    const div = document.createElement("div");
    const input = document.createElement("input");

    expect(isGlossaryToggleEvent({ key: "?", shiftKey: true, target: div })).toBe(true);
    expect(isGlossaryToggleEvent({ key: "?", shiftKey: false, target: div })).toBe(true);
    expect(isGlossaryToggleEvent({ key: "?", shiftKey: true, ctrlKey: true, target: div })).toBe(false);
    expect(isGlossaryToggleEvent({ key: "?", shiftKey: true, metaKey: true, target: div })).toBe(false);
    expect(isGlossaryToggleEvent({ key: "?", shiftKey: true, altKey: true, target: div })).toBe(false);
    expect(isGlossaryToggleEvent({ key: "?", isComposing: true, target: div })).toBe(false);
    expect(isGlossaryToggleEvent({ key: "?", shiftKey: true, repeat: true, target: div })).toBe(false);
    expect(isGlossaryToggleEvent({ key: "?", defaultPrevented: true, target: div })).toBe(false);
    expect(isGlossaryToggleEvent({ key: "?", shiftKey: true, target: input })).toBe(false);
    expect(isGlossaryToggleEvent({ key: "/", target: div })).toBe(false);
  });

  it("matches Escape and '/' drawer keyboard events accurately", () => {
    const div = document.createElement("div");
    const input = document.createElement("input");

    expect(isDrawerEscapeEvent({ key: "Escape", target: div })).toBe(true);
    expect(isDrawerEscapeEvent({ key: "Escape", target: input })).toBe(true);
    expect(isDrawerEscapeEvent({ key: "Escape", ctrlKey: true, target: div })).toBe(false);
    expect(isDrawerEscapeEvent({ key: "Enter", target: div })).toBe(false);

    expect(isDrawerSearchFocusEvent({ key: "/", target: div })).toBe(true);
    expect(isDrawerSearchFocusEvent({ key: "/", repeat: true, target: div })).toBe(false);
    expect(isDrawerSearchFocusEvent({ key: "/", target: input })).toBe(false);
    expect(isDrawerSearchFocusEvent({ key: "/", metaKey: true, target: div })).toBe(false);
  });

  it("filters glossary terms by category and query", () => {
    const tr = (key) => resolveMessage(enUs, key) || key;

    expect(filterGlossaryTerms(GLOSSARY_TERMS, "", "all", tr)).toHaveLength(GLOSSARY_TERMS.length);
    const dynamics = filterGlossaryTerms(GLOSSARY_TERMS, "", "dynamics", tr);
    expect(dynamics.map((t) => t.id)).toEqual(["tension", "lever", "causalLoop", "keyFactors"]);

    const byChineseKeyword = filterGlossaryTerms(GLOSSARY_TERMS, "效應比", "all", tr);
    expect(byChineseKeyword.map((t) => t.id)).toContain("leverage");

    const byFormula = filterGlossaryTerms(GLOSSARY_TERMS, "delay(name, dt, 0)", "all", tr);
    expect(byFormula.map((t) => t.id)).toEqual(["delay"]);
  });

  it("filters shortcut items by query", () => {
    const tr = (key) => resolveMessage(enUs, key) || key;

    expect(filterShortcuts(SHORTCUT_ITEMS, "", tr)).toHaveLength(SHORTCUT_ITEMS.length);
    const matches = filterShortcuts(SHORTCUT_ITEMS, "Ctrl", tr);
    expect(matches.map((s) => s.id)).toEqual(["generateProposal"]);
  });
});

describe("GlossaryDrawer.vue", () => {
  const wrappers = [];

  afterEach(() => {
    while (wrappers.length) {
      wrappers.pop().unmount();
    }
  });

  it("renders core causal concepts including Tension, Factor, Lever, Causal loop, and Leverage in en-us", () => {
    const wrapper = mountDrawer({ modelValue: true }, "en-us");
    wrappers.push(wrapper);

    const cards = wrapper.findAll("[data-testid='glossary-term-card']");
    expect(cards).toHaveLength(GLOSSARY_TERMS.length);

    const text = wrapper.text();
    expect(text).toContain("Factor");
    expect(text).toContain("Tension");
    expect(text).toContain("Lever");
    expect(text).toContain("Causal loop");
    expect(text).toContain("Leverage");
    expect(text).toContain("net² / [C · (C + E)]");
  });

  it("renders all concepts and shortcuts in zh-tw without raw i18n keys", () => {
    const wrapper = mountDrawer({ modelValue: true }, "zh-tw");
    wrappers.push(wrapper);

    const text = wrapper.text();
    expect(text).toContain("因果概念詞彙與快捷鍵");
    expect(text).toContain("組織張力");
    expect(text).toContain("因素");
    expect(text).toContain("槓桿點");
    expect(text).toContain("因果反饋迴路");
    expect(text).toContain("效應比");
    expect(text).not.toContain("glossaryDrawer.");
    expect(text).not.toContain("glossary.");
  });

  it("searches concepts, shows empty state when unmatched, and clears filters", async () => {
    const wrapper = mountDrawer({ modelValue: true }, "en-us");
    wrappers.push(wrapper);

    const input = wrapper.find("[data-testid='glossary-search-input']");
    await input.setValue("Tension");

    const filteredCards = wrapper.findAll("[data-testid='glossary-term-card']");
    expect(filteredCards.length).toBeGreaterThanOrEqual(1);
    expect(filteredCards.some((c) => c.attributes("data-term-id") === "tension")).toBe(true);

    await input.setValue("zzzz-no-such-concept-xyz");
    expect(wrapper.findAll("[data-testid='glossary-term-card']")).toHaveLength(0);
    expect(wrapper.find("[data-testid='glossary-empty-state']").exists()).toBe(true);

    await wrapper.find("[data-testid='glossary-clear-filters']").trigger("click");
    expect(wrapper.findAll("[data-testid='glossary-term-card']")).toHaveLength(GLOSSARY_TERMS.length);
  });

  it("filters concepts by category chip", async () => {
    const wrapper = mountDrawer({ modelValue: true }, "en-us");
    wrappers.push(wrapper);

    await wrapper.find("[data-testid='glossary-category-actions']").trigger("click");
    const actionIds = wrapper
      .findAll("[data-testid='glossary-term-card']")
      .map((el) => el.attributes("data-term-id"));
    expect(actionIds).toEqual(["action", "impact", "netBenefit", "leverage"]);

    await wrapper.find("[data-testid='glossary-category-all']").trigger("click");
    expect(wrapper.findAll("[data-testid='glossary-term-card']")).toHaveLength(GLOSSARY_TERMS.length);
  });

  it("switches to Shortcuts tab, displays keycaps, and filters shortcuts", async () => {
    const wrapper = mountDrawer({ modelValue: true }, "en-us");
    wrappers.push(wrapper);

    await wrapper.find("[data-testid='glossary-tab-shortcuts']").trigger("click");
    const items = wrapper.findAll("[data-testid='glossary-shortcut-item']");
    expect(items).toHaveLength(SHORTCUT_ITEMS.length);
    expect(wrapper.text()).toContain("Toggle Glossary & Shortcuts");
    expect(wrapper.findAll("kbd.shortcut-kbd").length).toBeGreaterThanOrEqual(SHORTCUT_ITEMS.length);

    await wrapper.find("[data-testid='glossary-search-input']").setValue("Zoom");
    const filtered = wrapper.findAll("[data-testid='glossary-shortcut-item']");
    expect(filtered).toHaveLength(1);
    expect(filtered[0].attributes("data-shortcut-id")).toBe("zoomGraph");
  });

  it("focuses the search input when '/' is pressed while drawer is open", async () => {
    const wrapper = mountDrawer({ modelValue: true }, "en-us");
    wrappers.push(wrapper);

    const searchInputEl = wrapper.find("[data-testid='glossary-search-input']").element;
    expect(document.activeElement).not.toBe(searchInputEl);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
    await wrapper.vm.$nextTick();

    expect(document.activeElement).toBe(searchInputEl);
  });

  it("emits update:modelValue(false) on close button and resets filters when closed", async () => {
    const wrapper = mountDrawer({ modelValue: true }, "en-us");
    wrappers.push(wrapper);

    await wrapper.find("[data-testid='glossary-search-input']").setValue("Leverage");
    await wrapper.find("[data-testid='glossary-category-actions']").trigger("click");

    await wrapper.find("[data-testid='glossary-drawer-close']").trigger("click");
    expect(wrapper.emitted("update:modelValue")).toEqual([[false]]);

    await wrapper.setProps({ modelValue: false });
    expect(wrapper.vm.searchQuery).toBe("");
    expect(wrapper.vm.selectedCategory).toBe("all");
  });
});

describe("Layout.vue GlossaryDrawer integration & global '?' shortcut", () => {
  const wrappers = [];

  afterEach(() => {
    while (wrappers.length) {
      wrappers.pop().unmount();
    }
    resetFeatureFlags();
  });

  it("toggles GlossaryDrawer from the header button", async () => {
    const wrapper = mountLayout({ loggedIn: true });
    wrappers.push(wrapper);

    const headerBtn = wrapper.find("[data-testid='header-glossary-btn']");
    expect(headerBtn.exists()).toBe(true);
    expect(wrapper.vm.glossaryDrawerOpen).toBe(false);

    await headerBtn.trigger("click");
    expect(wrapper.vm.glossaryDrawerOpen).toBe(true);
    expect(wrapper.find("[data-testid='glossary-drawer-stub']").exists()).toBe(true);

    await headerBtn.trigger("click");
    expect(wrapper.vm.glossaryDrawerOpen).toBe(false);
  });

  it("opens GlossaryDrawer from the mobile/right navigation drawer item and closes rightDrawerOpen", async () => {
    const wrapper = mountLayout({ loggedIn: true, isXs: true });
    wrappers.push(wrapper);

    wrapper.vm.rightDrawerOpen = true;
    await wrapper.vm.$nextTick();

    const mobileItem = wrapper.find("[data-testid='mobile-glossary-item']");
    expect(mobileItem.exists()).toBe(true);

    await mobileItem.trigger("click");
    expect(wrapper.vm.glossaryDrawerOpen).toBe(true);
    expect(wrapper.vm.rightDrawerOpen).toBe(false);
  });

  it("toggles GlossaryDrawer on global '?' keydown and closes on Escape", async () => {
    const wrapper = mountLayout({ loggedIn: false });
    wrappers.push(wrapper);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", shiftKey: true, bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(wrapper.vm.glossaryDrawerOpen).toBe(true);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(wrapper.vm.glossaryDrawerOpen).toBe(false);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", shiftKey: true, bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(wrapper.vm.glossaryDrawerOpen).toBe(true);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", shiftKey: true, bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(wrapper.vm.glossaryDrawerOpen).toBe(false);
  });

  it("ignores '?' keydown inside input, textarea, select, contenteditable, and modifier combos", async () => {
    const wrapper = mountLayout({ loggedIn: true });
    wrappers.push(wrapper);

    const editableTags = ["input", "textarea", "select"];
    for (const tag of editableTags) {
      const el = document.createElement(tag);
      document.body.appendChild(el);
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "?", shiftKey: true, bubbles: true }));
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.glossaryDrawerOpen).toBe(false);
      el.remove();
    }

    const ceDiv = document.createElement("div");
    ceDiv.setAttribute("contenteditable", "true");
    document.body.appendChild(ceDiv);
    ceDiv.dispatchEvent(new KeyboardEvent("keydown", { key: "?", shiftKey: true, bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(wrapper.vm.glossaryDrawerOpen).toBe(false);
    ceDiv.remove();

    for (const mod of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", shiftKey: true, ...mod, bubbles: true }));
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.glossaryDrawerOpen).toBe(false);
    }

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", shiftKey: true, repeat: true, bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(wrapper.vm.glossaryDrawerOpen).toBe(false);
  });

  it("removes global keydown listener on unmount and respects feature flag gating", async () => {
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const wrapper = mountLayout({ loggedIn: true });
    wrapper.unmount();
    expect(removeSpy).toHaveBeenCalledWith("keydown", expect.any(Function));
    removeSpy.mockRestore();

    initFeatureFlags({
      flags: {
        ...FLAG_DEFINITIONS,
        inlineGlossaryDrawer: { enabled: false, default: false }
      }
    });
    const gatedWrapper = mountLayout({ loggedIn: true });
    wrappers.push(gatedWrapper);

    expect(gatedWrapper.find("[data-testid='header-glossary-btn']").exists()).toBe(false);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", shiftKey: true, bubbles: true }));
    await gatedWrapper.vm.$nextTick();
    expect(gatedWrapper.vm.glossaryDrawerOpen).toBe(false);
  });
});

describe("Bilingual i18n integrity (en-us & zh-tw)", () => {
  const allReferencedKeys = [
    ...GLOSSARY_TERMS.flatMap((t) =>
      [t.termKey, t.textKey, t.formulaNoteKey].filter(Boolean)
    ),
    ...SHORTCUT_ITEMS.flatMap((s) => [s.labelKey, s.descriptionKey, s.contextKey]),
    "glossaryDrawer.title",
    "glossaryDrawer.subtitle",
    "glossaryDrawer.tooltip",
    "glossaryDrawer.toggleAria",
    "glossaryDrawer.menuLabel",
    "glossaryDrawer.menuCaption",
    "glossaryDrawer.searchPlaceholder",
    "glossaryDrawer.tabConcepts",
    "glossaryDrawer.tabShortcuts",
    "glossaryDrawer.categoryAll",
    "glossaryDrawer.categoryModeling",
    "glossaryDrawer.categoryDynamics",
    "glossaryDrawer.categoryActions",
    "glossaryDrawer.formulaLabel",
    "glossaryDrawer.noResults",
    "glossaryDrawer.clearFilters",
    "glossaryDrawer.fullHelpLink",
    "glossaryDrawer.footerHint"
  ];

  it("has valid non-empty translations in both en-us and zh-tw without vue-i18n special chars", () => {
    expect(GLOSSARY_CATEGORIES).toEqual(["all", "modeling", "dynamics", "actions"]);

    for (const key of allReferencedKeys) {
      const enVal = resolveMessage(enUs, key);
      const zhVal = resolveMessage(zhTw, key);

      expect(typeof enVal, `Missing en-us key: ${key}`).toBe("string");
      expect(typeof zhVal, `Missing zh-tw key: ${key}`).toBe("string");
      expect(enVal.trim().length, `Empty en-us key: ${key}`).toBeGreaterThan(0);
      expect(zhVal.trim().length, `Empty zh-tw key: ${key}`).toBeGreaterThan(0);

      expect(enVal).not.toMatch(/[@|{]/);
      expect(zhVal).not.toMatch(/[@|{]/);
      expect(enVal).not.toMatch(/[\u4e00-\u9fff]/);
    }

    expect(zhTw.glossary.leverage.term).toBe("效應比");
  });
});
