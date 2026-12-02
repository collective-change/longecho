import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount } from "@vue/test-utils";
import * as All from "quasar";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import messages from "@/i18n";
import CustomUnitConversionsModal from "@/components/Model/Modals/CustomUnitConversionsModal.vue";
import ConfigOrgModel from "@/components/Model/Modals/ConfigOrgModel.vue";
import { useModelStore } from "@/store/store-model";
import { useOrgsStore } from "@/store/store-orgs";
import { canonicalizeModelData, createModelSnapshot, verifySnapshotIntegrity } from "@/utils/modelSnapshots";
import { validateFormulaSyntax } from "@/utils/formulaHelper";

const { Quasar } = All;
const components = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

function createTestI18n(locale = "en-us") {
  return createI18n({
    legacy: false,
    locale,
    fallbackLocale: "en-us",
    messages
  });
}

function createTestStore(modelOverrides = {}) {
  const store = createPinia();
  setActivePinia(store);
  const orgs = useOrgsStore(store);
  orgs.$patch({
    currentOrg: { id: "org-1", name: "Test Org", currency: "USD" }
  });
  const model = useModelStore(store);
  model.$patch({
    currentModel: {
      id: "model-1",
      orgId: "org-1",
      name: "Test Model",
      isOrgMainModel: true,
      simulationParams: {
        timeStepNumber: 1,
        timeStepUnit: "months",
        numTimeSteps: 12,
        timeStepGrowthRate: 0,
        finalTimeNumber: 12,
        finalTimeUnit: "months",
        worldToOrgWeightingRatio: 0.5,
        orgWeightingFactor: 1,
        worldWeightingFactor: 1
      },
      roleNodes: {
        averageEffortCostPerHour: "n1",
        effort: "n1",
        spending: "n1",
        orgCost: "n1",
        worldCost: "n1",
        orgBenefit: "n1",
        worldBenefit: "n1"
      },
      customUnitConversions: [
        { fromUnit: "box", toUnit: "count", ratio: 12, aliases: ["boxes"] },
        { fromUnit: "FTE", toUnit: "workhours", ratio: 40, aliases: ["FTEs", "fte"] }
      ],
      ...modelOverrides
    },
    nodes: [
      { id: "n1", symbol: "sales", name: "Units Sold", symbolFormula: "100", sysFormula: "100" }
    ]
  });

  return { store, model };
}

describe("Custom Unit Conversion Registry UI, Store & Helpers (todo524)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe("useModelStore customUnitConversions actions", () => {
    it("persists valid rules via add/update/delete and blocks cyclic or non-positive rules", async () => {
      const { model } = createTestStore();
      const updateModelSpy = vi.spyOn(model, "updateModel").mockResolvedValue(undefined);

      const added = await model.addCustomUnitConversion({
        modelId: "model-1",
        conversion: { fromUnit: "pallet", toUnit: "boxes", ratio: 10, aliases: ["pallets"] }
      });
      expect(added.ok).toBe(true);
      expect(updateModelSpy).toHaveBeenCalledWith({
        modelId: "model-1",
        updates: {
          customUnitConversions: [
            { fromUnit: "box", toUnit: "count", ratio: 12, aliases: ["boxes"] },
            { fromUnit: "FTE", toUnit: "workhours", ratio: 40, aliases: ["FTEs", "fte"] },
            { fromUnit: "pallet", toUnit: "boxes", ratio: 10, aliases: ["pallets"] }
          ]
        }
      });

      updateModelSpy.mockClear();
      const badRatio = await model.addCustomUnitConversion({
        modelId: "model-1",
        conversion: { fromUnit: "crate", toUnit: "count", ratio: -5, aliases: [] }
      });
      expect(badRatio.ok).toBe(false);
      expect(updateModelSpy).not.toHaveBeenCalled();

      const badCycle = await model.setCustomUnitConversions({
        modelId: "model-1",
        conversions: [
          { fromUnit: "box", toUnit: "crate", ratio: 2, aliases: [] },
          { fromUnit: "crate", toUnit: "box", ratio: 0.5, aliases: [] }
        ]
      });
      expect(badCycle.ok).toBe(false);
      expect(updateModelSpy).not.toHaveBeenCalled();

      const updated = await model.updateCustomUnitConversion({
        modelId: "model-1",
        fromUnit: "box",
        updates: { ratio: 24 }
      });
      expect(updated.ok).toBe(true);
      expect(updateModelSpy).toHaveBeenCalledWith({
        modelId: "model-1",
        updates: {
          customUnitConversions: [
            { fromUnit: "box", toUnit: "count", ratio: 24, aliases: ["boxes"] },
            { fromUnit: "FTE", toUnit: "workhours", ratio: 40, aliases: ["FTEs", "fte"] }
          ]
        }
      });

      updateModelSpy.mockClear();
      const deleted = await model.deleteCustomUnitConversion({
        modelId: "model-1",
        fromUnit: "FTE"
      });
      expect(deleted.ok).toBe(true);
      expect(updateModelSpy).toHaveBeenCalledWith({
        modelId: "model-1",
        updates: {
          customUnitConversions: [
            { fromUnit: "box", toUnit: "count", ratio: 12, aliases: ["boxes"] }
          ]
        }
      });

      const { model: currencyModel } = createTestStore({ currency: "USD" });
      const currencyUpdateSpy = vi.spyOn(currencyModel, "updateModel").mockResolvedValue(undefined);
      const blockedCurrency = await currencyModel.setCustomUnitConversions({
        modelId: "model-1",
        conversions: [{ fromUnit: "USD", toUnit: "count", ratio: 1, aliases: [] }]
      });
      expect(blockedCurrency.ok).toBe(false);
      expect(blockedCurrency.errors.some(e => e.code === "from_unit_reserved")).toBe(true);
      expect(currencyUpdateSpy).not.toHaveBeenCalled();
    });
  });

  describe("CustomUnitConversionsModal component", () => {
    const mountModal = (store, props = {}, locale = "en-us") => {
      return mount(CustomUnitConversionsModal, {
        props: {
          modelValue: true,
          model: useModelStore(store).currentModel,
          ...props
        },
        global: {
          plugins: [[Quasar, { components }], store, createTestI18n(locale)],
          stubs: {
            "q-dialog": { template: "<div><slot /></div>" }
          }
        }
      });
    };

    it("renders existing conversions, badge count, and filters by search query", () => {
      const { store } = createTestStore();
      const wrapper = mountModal(store);

      expect(wrapper.text()).toContain("Custom Unit Conversions");
      expect(wrapper.text()).toContain("1 box = 12 count");
      expect(wrapper.text()).toContain("1 FTE = 40 workhours");
      expect(wrapper.vm.conversionsList).toHaveLength(2);

      wrapper.vm.searchQuery = "fte";
      expect(wrapper.vm.filteredConversions).toHaveLength(1);
      expect(wrapper.vm.filteredConversions[0].fromUnit).toBe("FTE");
    });

    it("shows instant live preview for valid inputs and blocks cyclic or non-positive rules", async () => {
      const { store, model } = createTestStore();
      const addSpy = vi.fn().mockResolvedValue({ ok: true });
      model.addCustomUnitConversion = addSpy;

      const wrapper = mountModal(store);

      wrapper.vm.form = {
        fromUnit: "pallet",
        ratio: 10,
        toUnit: "boxes",
        aliasesInput: "pallets"
      };
      await wrapper.vm.$nextTick();

      expect(wrapper.find('[data-testid="conversion-preview-banner"]').exists()).toBe(true);
      expect(wrapper.text()).toContain("1 pallet = 10 boxes");

      // Non-positive ratio shows error and blocks submit
      wrapper.vm.form.ratio = 0;
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-testid="conversion-error-banner"]').exists()).toBe(true);
      await wrapper.vm.saveConversion();
      expect(addSpy).not.toHaveBeenCalled();

      // Self-cycle shows error and blocks submit
      wrapper.vm.form = {
        fromUnit: "crate",
        ratio: 5,
        toUnit: "crate",
        aliasesInput: ""
      };
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-testid="conversion-error-banner"]').exists()).toBe(true);
      await wrapper.vm.saveConversion();
      expect(addSpy).not.toHaveBeenCalled();

      // Org currency collision shows error and blocks submit
      wrapper.vm.form = {
        fromUnit: "USD",
        ratio: 10,
        toUnit: "count",
        aliasesInput: ""
      };
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-testid="conversion-error-banner"]').exists()).toBe(true);
      await wrapper.vm.saveConversion();
      expect(addSpy).not.toHaveBeenCalled();

      // Valid submission dispatches addCustomUnitConversion
      wrapper.vm.form = {
        fromUnit: "pallet",
        ratio: 10,
        toUnit: "boxes",
        aliasesInput: "pallets"
      };
      await wrapper.vm.$nextTick();
      await wrapper.vm.saveConversion();
      expect(addSpy).toHaveBeenCalledWith({
        modelId: "model-1",
        conversion: {
          fromUnit: "pallet",
          toUnit: "boxes",
          ratio: 10,
          aliases: ["pallets"]
        }
      });
    });

    it("supports editing, deleting, readOnly mode, and zh-tw localization", async () => {
      const { store, model } = createTestStore();
      const updateSpy = vi.fn().mockResolvedValue({ ok: true });
      const deleteSpy = vi.fn().mockResolvedValue({ ok: true });
      model.updateCustomUnitConversion = updateSpy;
      model.deleteCustomUnitConversion = deleteSpy;

      const wrapper = mountModal(store);
      wrapper.vm.startEditing({
        fromUnit: "box",
        toUnit: "count",
        ratio: 12,
        aliases: ["boxes"]
      });
      wrapper.vm.form.ratio = 24;
      await wrapper.vm.saveConversion();
      expect(updateSpy).toHaveBeenCalledWith({
        modelId: "model-1",
        fromUnit: "box",
        updates: {
          fromUnit: "box",
          toUnit: "count",
          ratio: 24,
          aliases: ["boxes"]
        }
      });

      wrapper.vm.confirmDelete("FTE");
      expect(deleteSpy).toHaveBeenCalledWith({
        modelId: "model-1",
        fromUnit: "FTE"
      });

      const roWrapper = mountModal(store, { readOnly: true });
      expect(roWrapper.find("form").exists()).toBe(false);

      const zhWrapper = mountModal(store, {}, "zh-tw");
      expect(zhWrapper.text()).toContain("自訂單位換算");
      expect(zhWrapper.text()).toContain("新增換算規則");
    });
  });

  describe("ConfigOrgModel integration, snapshots & formulaHelper", () => {
    it("renders Custom Unit Conversions summary in Model Settings and preserves latest rules on save", async () => {
      const { store, model } = createTestStore();
      const updateModelSpy = vi.spyOn(model, "updateModel").mockResolvedValue(undefined);

      const wrapper = mount(ConfigOrgModel, {
        global: {
          plugins: [[Quasar, { components }], store, createTestI18n("en-us")],
          stubs: {
            "q-dialog": { template: "<div><slot /></div>" },
            "custom-variables-modal": true,
            "custom-unit-conversions-modal": true
          }
        }
      });

      expect(wrapper.find('[data-testid="custom-unit-conversions-section"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="custom-unit-conversions-count"]').text()).toBe("2");
      expect(wrapper.text()).toContain("1 box");
      expect(wrapper.text()).toContain("12 count");

      // Simulate a conversion added via the child modal after ConfigOrgModel mounted
      const updatedConversions = [
        { fromUnit: "box", toUnit: "count", ratio: 24, aliases: ["boxes"] }
      ];
      model.$patch({
        currentModel: {
          ...model.currentModel,
          customUnitConversions: updatedConversions
        }
      });

      wrapper.vm.submitModel();
      expect(updateModelSpy).toHaveBeenCalledWith({
        modelId: "model-1",
        updates: expect.objectContaining({
          customUnitConversions: updatedConversions
        })
      });
    });

    it("includes customUnitConversions in canonical snapshots when present without changing legacy hashes", () => {
      const legacyCanonical = canonicalizeModelData({ id: "m1", name: "M" }, []);
      expect("customUnitConversions" in legacyCanonical.settings).toBe(false);

      const snap = createModelSnapshot(
        {
          id: "m1",
          name: "M",
          customUnitConversions: [{ fromUnit: "box", toUnit: "count", ratio: 12, aliases: ["boxes"] }]
        },
        []
      );
      expect(snap.modelSettings.customUnitConversions).toHaveLength(1);
      expect(verifySnapshotIntegrity(snap).valid).toBe(true);
    });

    it("recognizes custom unit names, target units, and aliases in validateFormulaSyntax", () => {
      const res = validateFormulaSyntax("10 boxes + 24 count", {
        availableSymbols: [],
        allNodes: [],
        customUnitConversions: [
          { fromUnit: "box", toUnit: "count", ratio: 12, aliases: ["boxes"] }
        ]
      });
      expect(res.valid).toBe(true);
      expect(res.unknownSymbols).not.toContain("boxes");

      const targetRes = validateFormulaSyntax("2 crates + 6 bottles", {
        availableSymbols: [],
        allNodes: [],
        customUnitConversions: [
          { fromUnit: "crate", toUnit: "bottles", ratio: 6, aliases: ["crates"] }
        ]
      });
      expect(targetRes.valid).toBe(true);
      expect(targetRes.unknownSymbols).not.toContain("crates");
      expect(targetRes.unknownSymbols).not.toContain("bottles");
    });
  });
});
