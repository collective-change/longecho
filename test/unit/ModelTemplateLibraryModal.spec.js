import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { parse } from "mathjs";
import { createI18n } from "vue-i18n";
import enUs from "../../src/i18n/en-us";

const batchOps = [];

vi.mock("@/boot/firebase", () => ({
  firebaseDb: {},
  firebaseAuth: { currentUser: { uid: "test-user" } }
}));

vi.mock("firebase/firestore", () => ({
  collection: (_db, ...segments) => ({ type: "collection", path: segments.join("/") }),
  doc: (first, ...rest) => {
    if (first && first.type === "collection") {
      const id = rest[0] || "doc_id";
      return { path: `${first.path}/${id}`, id };
    }
    return { path: rest.join("/"), id: rest[rest.length - 1] };
  },
  serverTimestamp: () => "SERVER_TS",
  arrayUnion: (...items) => ({ __op: "arrayUnion", items }),
  writeBatch: () => ({
    set: (ref, data, options) => batchOps.push({ type: "set", ref, data, options }),
    update: (ref, data) => batchOps.push({ type: "update", ref, data }),
    commit: async () => {}
  })
}));

const { default: ModelTemplateLibraryModal } = await import(
  "../../src/components/Model/Modals/ModelTemplateLibraryModal.vue"
);
const { useModelStore } = await import("../../src/store/store-model");

describe("ModelTemplateLibraryModal.vue", () => {
  let i18n;

  beforeEach(() => {
    i18n = createI18n({
      legacy: true,
      locale: "en-us",
      messages: {
        "en-us": enUs
      }
    });
  });

  const stubComponents = {
    "q-dialog": { template: "<div><slot /></div>" },
    "q-card": { template: "<div><slot /></div>" },
    "q-card-section": { template: "<div><slot /></div>" },
    "q-card-actions": { template: "<div><slot /></div>" },
    "q-btn": { props: ["label"], template: "<button>{{ label }}<slot /></button>" },
    "q-icon": { template: "<i></i>" },
    "q-badge": { template: "<span><slot /></span>" },
    "q-chip": { template: "<span><slot /></span>" },
    "q-input": { template: "<input />" },
    "q-table": { template: "<div><slot /></div>" },
    "q-td": { template: "<div><slot /></div>" },
    "q-list": { template: "<div><slot /></div>" },
    "q-item": { template: "<div><slot /></div>" },
    "q-item-section": { template: "<div><slot /></div>" },
    "q-item-label": { template: "<div><slot /></div>" }
  };

  it("renders modal title, category filters, and template cards", () => {
    const wrapper = mount(ModelTemplateLibraryModal, {
      props: {
        modelValue: true,
        model: { id: "test_m1", name: "Operations Model" },
        nodes: []
      },
      global: {
        plugins: [i18n],
        stubs: stubComponents
      }
    });

    expect(wrapper.text()).toContain(enUs.templateLibraryModalTitle);
    expect(wrapper.text()).toContain("Emergency Disaster Relief & Surge Logistics");
    expect(wrapper.text()).toContain("Community Preventative Care & Mobile Health");
  });

  it("filters templates by category", async () => {
    const wrapper = mount(ModelTemplateLibraryModal, {
      props: {
        modelValue: true,
        model: { id: "test_m1" },
        nodes: []
      },
      global: {
        plugins: [i18n],
        stubs: stubComponents
      }
    });

    await wrapper.setData({ selectedCategory: "Education" });
    expect(wrapper.vm.filteredTemplates).toHaveLength(1);
    expect(wrapper.vm.filteredTemplates[0].id).toBe("education_digital_literacy");
  });

  it("switches to template preview mode", async () => {
    const wrapper = mount(ModelTemplateLibraryModal, {
      props: {
        modelValue: true,
        model: { id: "test_m1" },
        nodes: []
      },
      global: {
        plugins: [i18n],
        stubs: stubComponents
      }
    });

    const disasterTpl = wrapper.vm.templates[0];
    await wrapper.setData({ previewTemplate: disasterTpl });

    expect(wrapper.text()).toContain(enUs.backToTemplatesList);
    expect(wrapper.text()).toContain(enUs.cloneTemplateBtn);
    expect(wrapper.text()).toContain(enUs.templateFactorsTitle);
  });

  it("reconciles formulas, links, and classes via real modelStore.addNodes when cloning a template (todo583)", async () => {
    batchOps.length = 0;
    const pinia = createPinia();
    setActivePinia(pinia);
    const modelStore = useModelStore(pinia);
    modelStore.$patch({
      currentModel: { id: "test_m1", currency: "USD", customVariables: [], customUnitConversions: [] },
      nodes: []
    });
    const addNodesSpy = vi.spyOn(modelStore, "addNodes");

    const wrapper = mount(ModelTemplateLibraryModal, {
      props: {
        modelValue: true,
        model: { id: "test_m1", name: "Operations Model" },
        nodes: []
      },
      global: {
        plugins: [pinia, i18n],
        stubs: stubComponents
      }
    });

    const disasterTpl = wrapper.vm.templates.find((t) => t.id === "disaster_relief_surge");
    await wrapper.vm.confirmClone(disasterTpl);

    expect(addNodesSpy).toHaveBeenCalledTimes(1);
    const setOps = batchOps.filter((op) => op.type === "set");
    expect(setOps.length).toBe(disasterTpl.nodes.length);
    const persistedNodes = setOps.map((op) => op.data);
    const bySymbol = Object.fromEntries(persistedNodes.map((n) => [n.symbol, n]));

    // Every generated ID is mathjs-safe (no hyphens) and every sysFormula parses cleanly
    for (const n of persistedNodes) {
      expect(n.id).toMatch(/^[A-Za-z0-9_]+$/);
      if (n.sysFormula) {
        expect(() => parse(n.sysFormula)).not.toThrow();
      }
    }

    // Every formula referencing factors has resolved $<id> references (never bare short names)
    expect(bySymbol.suppliesStock.sysFormula).toBe(
      `delay($${bySymbol.suppliesStock.id}, 1) + $${bySymbol.inboundShipments.id} - $${bySymbol.rationsDistributed.id}`
    );
    expect(bySymbol.suppliesStock.influencers).toEqual(
      expect.arrayContaining([bySymbol.inboundShipments.id, bySymbol.rationsDistributed.id])
    );
    expect(bySymbol.suppliesStock.influencers).not.toContain(bySymbol.suppliesStock.id);
    expect(bySymbol.suppliesStock.blockingInfluencers).toEqual(
      expect.arrayContaining([bySymbol.inboundShipments.id, bySymbol.rationsDistributed.id])
    );

    expect(bySymbol.volunteerChurn.sysFormula).toBe(`$${bySymbol.volunteerReserves.id} * 0.05`);
    expect(bySymbol.volunteerChurn.influencers).toEqual([bySymbol.volunteerReserves.id]);
    expect(bySymbol.volunteerChurn.blockingInfluencers).toEqual([bySymbol.volunteerReserves.id]);
    expect(bySymbol.volunteerReserves.influencees).toContain(bySymbol.volunteerChurn.id);
    expect(bySymbol.inboundShipments.class).toBe("input");
    expect(bySymbol.communityReliefRate.class).toBe("output");
  });
});
