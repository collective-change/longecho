import { describe, it, expect, vi } from "vitest";
import { mount } from "@vue/test-utils";
import * as All from "quasar";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import fs from "node:fs";
import path from "node:path";
import messages from "@/i18n";
import ActionsChart from "@/components/Actions/ActionsChart.vue";
import { useActionsStore } from "@/store/store-actions";
import { useUiActionStore } from "@/store/store-uiAction";
import { useUiStore } from "@/store/store-ui";
import { useOrgsStore } from "@/store/store-orgs";
import {
  getDirectCost,
  computeNodeRadius,
  computeAdaptiveFlowpath,
  computeQuadMatrixLayout,
  computeFloatingCardPosition,
  extractActionMetrics
} from "@/utils/actionsMatrixGeometry";
import {
  FLAG_DEFINITIONS,
  initFeatureFlags,
  resetFeatureFlags
} from "@/utils/featureFlags";

const { Quasar } = All;
const components = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

function buildSampleScenario() {
  return {
    org: {
      id: "org-matrix-1",
      name: "Collective Change Lab",
      currency: "USD"
    },
    actions: [
      {
        id: "act-hl",
        title: "Automate Volunteer Intake Pipeline with Zero-Touch Scheduling",
        actionLeverage: 42.5,
        estEffortHrs: 12,
        ownDirectCost: 1500,
        sroiRatio: 6.4
      },
      {
        id: "act-sb",
        title: "Regional Microgrid Deployment",
        actionLeverage: 36.0,
        estEffortHrs: 180,
        totalDirectCost: 24000,
        marginalWorldBenefitNpv: 180000,
        marginalWorldCostNpv: 12000,
        outstandingDirectCosts: 24000
      },
      {
        id: "act-qt",
        title: "Zero-Cost Community Flyer",
        actionLeverage: 3.2,
        estEffortHrs: 8,
        ownDirectCost: 0,
        sroiRatio: 1.8
      },
      {
        id: "act-lp",
        title: "Legacy Archive Migration",
        actionLeverage: 1.8,
        estEffortHrs: 240,
        estSpending: 12000,
        sroiRatio: 1.1
      }
    ],
    relationships: [
      { blockerId: "act-hl", blockeeId: "act-sb", isBlocking: true },
      { blockerId: "act-qt", blockeeId: "act-lp", isBlocking: false }
    ]
  };
}

function mountActionsChart({
  actions = [],
  relationships = [],
  selectedActionId = null,
  uiActionChanged = false,
  org = { id: "org-matrix-1", name: "Test Org", currency: "USD" },
  locale = "en-us",
  dark = false,
  dialogMock = null
} = {}) {
  const store = createPinia();
  setActivePinia(store);

  const actionsStore = useActionsStore(store);
  const enrichedActions = actions.map((a) => ({
    ...a,
    blockerActionIds: relationships
      .filter((r) => r.blockeeId === a.id)
      .map((r) => r.blockerId),
    blockeeActionIds: relationships
      .filter((r) => r.blockerId === a.id)
      .map((r) => r.blockeeId)
  }));
  actionsStore.$patch({
    matchingActions: enrichedActions
  });

  const uiActionStore = useUiActionStore(store);
  uiActionStore.$patch({
    uiActionChanged
  });

  const uiStore = useUiStore(store);
  uiStore.$patch({
    selectedActionId
  });
  uiStore.setSelectedActionId = vi.fn((id) => {
    uiStore.selectedActionId = id;
  });

  const orgsStore = useOrgsStore(store);
  orgsStore.$patch({
    currentOrg: org
  });

  const qMock = {
    dark: { isActive: dark },
    dialog:
      dialogMock ||
      vi.fn(() => ({
        onOk: vi.fn((cb) => cb && cb())
      }))
  };

  const wrapper = mount(ActionsChart, {
    global: {
      plugins: [
        [Quasar, { components }],
        store,
        createI18n({ legacy: true, locale, messages })
      ],
      mocks: {
        $q: qMock
      }
    }
  });

  return { wrapper, store, uiStore, actionsStore, qMock };
}

describe("actionsMatrixGeometry.js", () => {
  it("extracts direct cost across fallback fields and guards negative/NaN values", () => {
    expect(getDirectCost({ ownDirectCost: 4200, totalDirectCost: 9000, estSpending: 1000 })).toBe(4200);
    expect(getDirectCost({ totalDirectCost: 3100, estSpending: 1000 })).toBe(3100);
    expect(getDirectCost({ estSpending: 850 })).toBe(850);
    expect(getDirectCost({ ownDirectCost: -50 })).toBe(0);
    expect(getDirectCost({ ownDirectCost: Number.NaN })).toBe(0);
    expect(getDirectCost(null)).toBe(0);
  });

  it("computes bounded cube-root node radii with legible zero-cost minimum", () => {
    expect(computeNodeRadius(0, 10000, 14, 46)).toBe(14);
    expect(computeNodeRadius(10000, 10000, 14, 46)).toBe(46);
    const mid = computeNodeRadius(1250, 10000, 14, 46);
    expect(mid).toBe(30);
  });

  it("computes perimeter-trimmed smooth cubic Bezier flowpaths without NaN", () => {
    const flow = computeAdaptiveFlowpath({
      sourceX: 100,
      sourceY: 120,
      sourceR: 20,
      targetX: 300,
      targetY: 260,
      targetR: 24,
      clearance: 4
    });

    expect(flow.d).toMatch(/^M-?\d+(\.\d+)?,-?\d+(\.\d+)? C/);
    expect(flow.d).not.toContain("NaN");
    expect(Math.hypot(flow.start[0] - 100, flow.start[1] - 120)).toBeCloseTo(24, 1);
    expect(Math.hypot(flow.end[0] - 300, flow.end[1] - 260)).toBeCloseTo(28, 1);

    const coincident = computeAdaptiveFlowpath({
      sourceX: 150,
      sourceY: 150,
      sourceR: 16,
      targetX: 150,
      targetY: 150,
      targetR: 16
    });
    expect(coincident.d).toMatch(/^M.* C/);
    expect(coincident.d).not.toContain("NaN");
  });

  it("computes quad-matrix layout and edge-aware floating card positions", () => {
    const layout = computeQuadMatrixLayout(880, 480);
    expect(layout.midX).toBe(440);
    expect(layout.midY).toBe(240);
    expect(layout.quadrants.highLeverage).toEqual({ x: 0, y: 0, width: 440, height: 240 });

    const rightPlace = computeFloatingCardPosition({
      anchorX: 120,
      anchorY: 120,
      containerWidth: 900,
      containerHeight: 540
    });
    expect(rightPlace.placement).toBe("right");
    expect(rightPlace.left).toBeGreaterThan(120);

    const flippedPlace = computeFloatingCardPosition({
      anchorX: 860,
      anchorY: 500,
      containerWidth: 900,
      containerHeight: 540
    });
    expect(flippedPlace.placement).toBe("top-left");
    expect(flippedPlace.left + 272).toBeLessThanOrEqual(900 - 12);
    expect(flippedPlace.top + 176).toBeLessThanOrEqual(540 - 12);
  });

  it("extracts comprehensive action metrics with SROI fallback calculation", () => {
    const metricsDirect = extractActionMetrics(
      { id: "a1", title: "Direct SROI", actionLeverage: 18.4, estEffortHrs: 24, ownDirectCost: 5000, sroiRatio: 4.25 },
      { currency: "USD", blocksCount: 2, blockedByCount: 1, isHighLeverage: true }
    );
    expect(metricsDirect.leverage).toBe("18");
    expect(metricsDirect.sroi).toBe("4.25:1");
    expect(metricsDirect.directCost).toBe("USD 5K");
    expect(metricsDirect.hours).toBe("24");
    expect(metricsDirect.blocksCount).toBe(2);
    expect(metricsDirect.blockedByCount).toBe(1);
    expect(metricsDirect.isHighLeverage).toBe(true);

    const metricsComputed = extractActionMetrics({
      id: "a2",
      title: "Computed SROI",
      actionLeverage: 9.5,
      estEffortHrs: 10,
      marginalWorldBenefitNpv: 200000,
      marginalWorldCostNpv: 20000,
      outstandingDirectCosts: 45000
    });
    expect(metricsComputed.sroi).toBe("4.00:1");
  });
});

describe("ActionsChart.vue — Aesthetic Overhaul (todo568)", () => {
  it("AC1: removes outdated radial sphere gradients, 5px pink lines, and clipped in-node text while preserving regression guards", () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), "src/components/Actions/ActionsChart.vue"),
      "utf8"
    );
    expect(source).not.toContain("sphereGradient");
    expect(source).not.toContain("radialGradient");
    expect(source).not.toContain("#faa8a8");
    expect(source).not.toContain("#ff9b9b");
    expect(source).not.toContain("stroke-width: 5px");
    expect(source).not.toContain('id", String');
    expect(source).not.toContain(".actionTitle");
    expect(source).not.toContain("wrap(");

    // Regression guards checked by e2ePersonaHarness.spec.js
    expect(source).toContain('"viewBox"');
    expect(source).toContain('"max-width", "100%"');
    expect(source).toContain("getDirectCost");

    const scenario = buildSampleScenario();
    const { wrapper } = mountActionsChart({
      actions: scenario.actions,
      relationships: scenario.relationships,
      org: scenario.org
    });

    expect(wrapper.find("#sphereGradient").exists()).toBe(false);
    expect(wrapper.find("radialGradient").exists()).toBe(false);
    expect(wrapper.findAll(".actionTitle")).toHaveLength(0);
    expect(wrapper.findAll(".tooltip")).toHaveLength(0);
  });

  it("AC2: renders modern glassmorphic nodes with crisp borders, zero-cost visibility, and ambient selection glow", async () => {
    const scenario = buildSampleScenario();
    const { wrapper, uiStore } = mountActionsChart({
      actions: scenario.actions,
      relationships: scenario.relationships,
      org: scenario.org
    });

    expect(wrapper.find("defs #nodeGlassGradient").exists()).toBe(true);
    expect(wrapper.find("defs #nodeGlassHoverGradient").exists()).toBe(true);
    expect(wrapper.find("defs #nodeGlassSelectedGradient").exists()).toBe(true);
    expect(wrapper.find("defs #nodeAmbientGlow").exists()).toBe(true);

    const nodes = wrapper.findAll("g.action-node");
    expect(nodes).toHaveLength(4);

    // Zero-cost node still has legible radius >= 14
    const zeroCostBubble = wrapper.find('circle.bubble[data-action-id="act-qt"]');
    expect(zeroCostBubble.exists()).toBe(true);
    expect(Number(zeroCostBubble.attributes("r"))).toBeGreaterThanOrEqual(14);
    expect(wrapper.findAll("circle.bubble-halo")).toHaveLength(4);
    expect(wrapper.findAll("circle.bubble-rim")).toHaveLength(4);

    // Click triggers selection and ambient breathing class
    const hlNode = wrapper.find('g.action-node circle.bubble[data-action-id="act-hl"]');
    await hlNode.trigger("click");
    expect(uiStore.setSelectedActionId).toHaveBeenCalledWith("act-hl");
    await wrapper.vm.$nextTick();

    const hlGroup = wrapper
      .findAll("g.action-node")
      .find((g) => g.find('circle.bubble[data-action-id="act-hl"]').exists());
    expect(hlGroup.classes()).toContain("selected");
  });

  it("AC2: prompts confirmation dialog when uiActionChanged is true before switching selection", async () => {
    const scenario = buildSampleScenario();
    let okCallback = null;
    const dialogMock = vi.fn(() => ({
      onOk: vi.fn((cb) => {
        okCallback = cb;
      })
    }));

    const { wrapper, uiStore } = mountActionsChart({
      actions: scenario.actions,
      relationships: scenario.relationships,
      uiActionChanged: true,
      dialogMock
    });

    await wrapper.find('circle.bubble[data-action-id="act-sb"]').trigger("click");
    expect(dialogMock).toHaveBeenCalledTimes(1);
    expect(uiStore.setSelectedActionId).not.toHaveBeenCalled();

    okCallback();
    expect(uiStore.setSelectedActionId).toHaveBeenCalledWith("act-sb");
  });

  it("AC3: renders fluid 1.5px directed flowpaths with smooth arrowheads and hover illumination", async () => {
    const scenario = buildSampleScenario();
    const { wrapper } = mountActionsChart({
      actions: scenario.actions,
      relationships: scenario.relationships
    });

    expect(wrapper.find("defs marker#flowArrow").exists()).toBe(true);
    expect(wrapper.find("defs marker#flowArrowActive").exists()).toBe(true);

    const linkGroups = wrapper.findAll("g.blocking-link-group");
    expect(linkGroups).toHaveLength(2);

    const firstPath = linkGroups[0].find("path.blockingLink");
    expect(firstPath.attributes("d")).toMatch(/^M.* C/);
    expect(firstPath.attributes("marker-end")).toBe("url(#flowArrow)");

    // Hovering node act-hl illuminates its connected flowpath and dims unrelated links
    const hlGroup = wrapper
      .findAll("g.action-node")
      .find((g) => g.find('circle.bubble[data-action-id="act-hl"]').exists());
    await hlGroup.trigger("mouseenter");

    const updatedGroups = wrapper.findAll("g.blocking-link-group");
    const activeLink = updatedGroups.find(
      (g) => g.find('path.blockingLink[data-blocker-id="act-hl"]').exists()
    );
    const dimmedLink = updatedGroups.find(
      (g) => g.find('path.blockingLink[data-blocker-id="act-qt"]').exists()
    );

    expect(activeLink.classes()).toContain("is-highlighted");
    expect(activeLink.find("path.blockingLink").attributes("marker-end")).toBe("url(#flowArrowActive)");
    expect(dimmedLink.classes()).toContain("is-dimmed");

    // Leaving clears highlights
    await hlGroup.trigger("mouseleave");
    expect(activeLink.classes()).not.toContain("is-highlighted");
    expect(activeLink.find("path.blockingLink").attributes("marker-end")).toBe("url(#flowArrow)");
  });

  it("AC4: displays frosted-glass hover card with full metrics, XSS safety, and zero clipped text", async () => {
    const scenario = buildSampleScenario();
    scenario.actions[0].title =
      "<script>alert(1)</script> Long Strategic Action Title That Should Wrap Cleanly Without Any Text Clipping";

    const { wrapper } = mountActionsChart({
      actions: scenario.actions,
      relationships: scenario.relationships,
      org: scenario.org
    });

    // Hidden initially
    expect(wrapper.find('[data-testid="actions-matrix-hover-card"]').exists()).toBe(false);

    // Trigger mouseenter on act-hl
    const hlGroup = wrapper
      .findAll("g.action-node")
      .find((g) => g.find('circle.bubble[data-action-id="act-hl"]').exists());
    await hlGroup.trigger("mouseenter");

    const card = wrapper.find('[data-testid="actions-matrix-hover-card"]');
    expect(card.exists()).toBe(true);
    expect(card.find(".hover-card-title").text()).toBe(scenario.actions[0].title);
    expect(card.html()).not.toContain("<script>alert(1)</script>");
    expect(card.find('[data-testid="hover-card-leverage"]').text()).toBe("43");
    expect(card.find('[data-testid="hover-card-sroi"]').text()).toBe("6.40:1");
    expect(card.find('[data-testid="hover-card-direct-cost"]').text()).toBe("USD 1.5K");
    expect(card.find('[data-testid="hover-card-hours"]').text()).toContain("12 hrs");
    expect(card.find('[data-testid="hover-card-high-leverage-badge"]').exists()).toBe(true);
    expect(card.find('[data-testid="hover-card-blocks"]').text()).toContain("Blocks 1");

    // Repeated chart updates leak zero extra DOM nodes or tooltips
    wrapper.vm.updateActionsChart();
    wrapper.vm.updateActionsChart();
    expect(wrapper.findAll('[data-testid="actions-matrix-hover-card"]')).toHaveLength(1);
    expect(wrapper.findAll(".tooltip")).toHaveLength(0);

    // Keyboard focus & blur lifecycle
    await hlGroup.trigger("mouseleave");
    expect(wrapper.find('[data-testid="actions-matrix-hover-card"]').exists()).toBe(false);

    await hlGroup.trigger("focusin");
    expect(wrapper.find('[data-testid="actions-matrix-hover-card"]').exists()).toBe(true);

    await hlGroup.trigger("focusout");
    expect(wrapper.find('[data-testid="actions-matrix-hover-card"]').exists()).toBe(false);
  });

  it("AC5: renders quad-matrix background, adapts to light/dark themes and locales, and preserves visual harness snapshot integrity", async () => {
    const scenario = buildSampleScenario();

    const lightMount = mountActionsChart({
      actions: scenario.actions,
      relationships: scenario.relationships,
      selectedActionId: "act-hl",
      org: scenario.org,
      locale: "en-us",
      dark: false
    });

    const lightRoot = lightMount.wrapper.find(".actions-matrix-container");
    expect(lightRoot.attributes("data-theme")).toBe("light");
    expect(lightRoot.classes()).not.toContain("is-dark");
    expect(lightMount.wrapper.find("g.matrix-bg-layer").classes()).toContain("quad-matrix-enabled");
    expect(lightMount.wrapper.find("rect.quadrant-high-leverage").attributes("fill")).toBe(
      "url(#highLeverageQuadGradient)"
    );
    expect(lightMount.wrapper.find("text.quadrant-label-hl").text()).toBe("High-Leverage Zone");

    const zhMount = mountActionsChart({
      actions: scenario.actions,
      relationships: scenario.relationships,
      org: scenario.org,
      locale: "zh-tw",
      dark: true
    });
    const darkRoot = zhMount.wrapper.find(".actions-matrix-container");
    expect(darkRoot.attributes("data-theme")).toBe("dark");
    expect(darkRoot.classes()).toContain("is-dark");
    expect(zhMount.wrapper.find("text.quadrant-label-hl").text()).toBe("高效應比區");

    // Hover a node before capturing canonical visual harness snapshot
    const hlGroup = lightMount.wrapper
      .findAll("g.action-node")
      .find((g) => g.find('circle.bubble[data-action-id="act-hl"]').exists());
    await hlGroup.trigger("mouseenter");

    const extractHarnessSnapshot = (wrapper) => {
      const root = wrapper.find(".actions-matrix-container");
      const svg = wrapper.find("svg#actionsChartSvg");
      const layerClasses = wrapper
        .findAll("g.matrix-root > g")
        .map((g) => g.attributes("class"));
      const defIds = wrapper
        .findAll("defs > *")
        .map((el) => `${el.element.tagName.toLowerCase()}#${el.attributes("id")}`);
      const hlRect = wrapper.find("rect.quadrant-high-leverage");
      const nodes = wrapper.findAll("g.action-node").map((g) => {
        const bubble = g.find("circle.bubble");
        return {
          id: bubble.attributes("data-action-id"),
          transform: g.attributes("transform"),
          r: bubble.attributes("r"),
          classes: g.classes()
        };
      });
      const links = wrapper.findAll("g.blocking-link-group").map((g) => {
        const p = g.find("path.blockingLink");
        return {
          blockerId: p.attributes("data-blocker-id"),
          blockeeId: p.attributes("data-blockee-id"),
          d: p.attributes("d"),
          markerEnd: p.attributes("marker-end"),
          classes: g.classes()
        };
      });
      const card = wrapper.find('[data-testid="actions-matrix-hover-card"]');
      return {
        theme: root.attributes("data-theme"),
        viewBox: svg.attributes("viewBox"),
        layerClasses,
        defIds,
        highLeverageQuad: {
          x: hlRect.attributes("x"),
          y: hlRect.attributes("y"),
          width: hlRect.attributes("width"),
          height: hlRect.attributes("height"),
          fill: hlRect.attributes("fill")
        },
        nodes,
        links,
        hoverCard: card.exists()
          ? {
              title: card.find(".hover-card-title").text(),
              leverage: card.find('[data-testid="hover-card-leverage"]').text(),
              sroi: card.find('[data-testid="hover-card-sroi"]').text(),
              directCost: card.find('[data-testid="hover-card-direct-cost"]').text(),
              hours: card.find('[data-testid="hover-card-hours"]').text()
            }
          : null
      };
    };

    const visualHarness = {
      lightWithActiveCard: extractHarnessSnapshot(lightMount.wrapper),
      darkZhTwResting: extractHarnessSnapshot(zhMount.wrapper)
    };

    expect(visualHarness).toMatchSnapshot();
  });

  it("AC3: highlights endpoint nodes and active flowpath directly when hovering a link group", async () => {
    const scenario = buildSampleScenario();
    const { wrapper } = mountActionsChart({
      actions: scenario.actions,
      relationships: scenario.relationships
    });

    const linkGroups = wrapper.findAll("g.blocking-link-group");
    const targetLink = linkGroups.find((g) =>
      g.find('path.blockingLink[data-blocker-id="act-hl"]').exists()
    );
    const otherLink = linkGroups.find((g) =>
      g.find('path.blockingLink[data-blocker-id="act-qt"]').exists()
    );

    await targetLink.trigger("mouseenter");

    expect(targetLink.classes()).toContain("is-highlighted");
    expect(targetLink.find("path.blockingLink").attributes("marker-end")).toBe(
      "url(#flowArrowActive)"
    );
    expect(otherLink.classes()).toContain("is-dimmed");

    const findNode = (id) =>
      wrapper
        .findAll("g.action-node")
        .find((g) => g.find(`circle.bubble[data-action-id="${id}"]`).exists());

    expect(findNode("act-hl").classes()).toContain("is-neighbor");
    expect(findNode("act-sb").classes()).toContain("is-neighbor");
    expect(findNode("act-qt").classes()).toContain("is-dimmed");
    expect(findNode("act-lp").classes()).toContain("is-dimmed");

    await targetLink.trigger("mouseleave");

    expect(targetLink.classes()).not.toContain("is-highlighted");
    expect(targetLink.find("path.blockingLink").attributes("marker-end")).toBe("url(#flowArrow)");
    expect(otherLink.classes()).not.toContain("is-dimmed");
    expect(findNode("act-hl").classes()).not.toContain("is-neighbor");
    expect(findNode("act-qt").classes()).not.toContain("is-dimmed");
  });

  it("AC4: clears stale hover card and highlight state when hovered action is removed", async () => {
    const scenario = buildSampleScenario();
    const { wrapper, actionsStore } = mountActionsChart({
      actions: scenario.actions,
      relationships: scenario.relationships
    });

    const hlGroup = wrapper
      .findAll("g.action-node")
      .find((g) => g.find('circle.bubble[data-action-id="act-hl"]').exists());
    await hlGroup.trigger("mouseenter");
    expect(wrapper.find('[data-testid="actions-matrix-hover-card"]').exists()).toBe(true);

    actionsStore.$patch({
      matchingActions: scenario.actions
        .filter((a) => a.id !== "act-hl")
        .map((a) => ({ ...a, blockerActionIds: [], blockeeActionIds: [] }))
    });
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[data-testid="actions-matrix-hover-card"]').exists()).toBe(false);
    expect(wrapper.findAll("g.action-node.is-dimmed")).toHaveLength(0);
    expect(wrapper.findAll("g.blocking-link-group.is-dimmed")).toHaveLength(0);
  });

  it("AC5: gates quad-matrix background layer behind actionsMatrixRedesign feature flag", () => {
    const scenario = buildSampleScenario();
    try {
      initFeatureFlags({
        flags: {
          ...FLAG_DEFINITIONS,
          actionsMatrixRedesign: { enabled: false, default: false }
        }
      });

      const disabledMount = mountActionsChart({
        actions: scenario.actions,
        relationships: scenario.relationships,
        org: scenario.org
      });
      expect(
        disabledMount.wrapper.find("g.matrix-bg-layer").classes()
      ).not.toContain("quad-matrix-enabled");

      resetFeatureFlags();

      const enabledMount = mountActionsChart({
        actions: scenario.actions,
        relationships: scenario.relationships,
        org: scenario.org
      });
      expect(enabledMount.wrapper.find("g.matrix-bg-layer").classes()).toContain(
        "quad-matrix-enabled"
      );
    } finally {
      resetFeatureFlags();
    }
  });
});
