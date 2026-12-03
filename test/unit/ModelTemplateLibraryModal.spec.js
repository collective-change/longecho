import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import ModelTemplateLibraryModal from "../../src/components/Model/Modals/ModelTemplateLibraryModal.vue";
import { useModelStore } from "../../src/store/store-model";
import { createI18n } from "vue-i18n";
import enUs from "../../src/i18n/en-us";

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

  it("reconciles formulas, links, and classes when cloning a template (todo583)", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const modelStore = useModelStore(pinia);
    modelStore.$patch({ currentModel: { id: "test_m1", customVariables: [], customUnitConversions: [] } });
    const addedNodes = [];
    modelStore.addNode = vi.fn(async ({ node }) => {
      addedNodes.push(node);
      return node.id;
    });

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

    expect(addedNodes.length).toBe(disasterTpl.nodes.length);
    const bySymbol = Object.fromEntries(addedNodes.map((n) => [n.symbol, n]));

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
