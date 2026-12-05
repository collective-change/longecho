import { describe, it, expect, beforeEach } from "vitest";
import { mount } from "@vue/test-utils";
import * as All from "quasar";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import fs from "node:fs";
import path from "node:path";
import messages from "@/i18n";
import { useModelStore } from "@/store/store-model";
import { useUiStore } from "@/store/store-ui";
import { resetFeatureFlags } from "@/utils/featureFlags";
import DependencyGraph from "@/components/Model/DependencyGraph.vue";
import {
  computeCurvedLinkPath,
  resolveNodeRole,
  buildNodeDisplayLabel,
  wrapLabelLines,
  resolveLabelOverlaps,
  ROLE_BADGE_ICON_PATHS
} from "@/utils/dependencyGraphGeometry";

const { Quasar } = All;
const components = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

function mountRedesignedGraph({
  nodes = [],
  links = [],
  roleNodes = {},
  circularNodeIds = [],
  nodeGroups = [],
  expandedNodeGroups = [],
  dark = false,
  locale = "en-us"
} = {}) {
  const store = createPinia();
  setActivePinia(store);

  const nodesWithInfluencers = nodes.map((node) => {
    const incoming = links.filter((l) => l.target === node.id);
    return {
      ...node,
      influencers: incoming.map((l) => l.source),
      unusedInfluencers: incoming.filter((l) => l.isUnused).map((l) => l.source),
      blockingInfluencers: incoming.filter((l) => l.isBlocking).map((l) => l.source)
    };
  });
  const relaxedLinks = links
    .filter((l) => l.strengthFactor != null && l.strengthFactor < 1)
    .map((l) => ({
      influencerNodeId: l.source,
      influenceeNodeId: l.target,
      strengthFactor: l.strengthFactor
    }));

  const model = useModelStore(store);
  model.$patch({
    currentModel: {
      id: "model-redesign",
      name: "System Model",
      orgId: "org-1",
      roleNodes,
      nodeGroups,
      relaxedLinks
    },
    nodes: nodesWithInfluencers
  });

  for (const fn of [
    "addLink",
    "deleteLink",
    "relaxLink",
    "relaxLinkMore",
    "restoreLinkForce",
    "createNodeGroup",
    "addToNodeGroup",
    "removeNodeFromGroup",
    "disbandNodeGroup"
  ]) {
    model[fn] = () => {};
  }

  const ui = useUiStore(store);
  ui.$patch({
    selectedNodeId: null,
    selectedNodeGroupId: null,
    expandedNodeGroups: [...expandedNodeGroups],
    circularNodeIds: [...circularNodeIds],
    uiNodeChanged: false,
    uiNodeChangedFields: []
  });
  ui.setSelectedNodeId = (id) => {
    ui.selectedNodeId = id;
  };
  ui.setSelectedNodeGroupId = (id) => {
    ui.selectedNodeGroupId = id;
  };

  const wrapper = mount(DependencyGraph, {
    props: {
      initialCirclePositions: nodes
        .filter((n) => n.x != null && n.y != null)
        .map((n) => ({ id: n.id, x: n.x, y: n.y })),
      readOnly: false
    },
    global: {
      plugins: [
        [Quasar, { components }],
        store,
        createI18n({ legacy: true, locale, messages })
      ],
      mocks: {
        $q: {
          dark: { isActive: dark },
          dialog: () => ({ onOk: () => {} })
        }
      },
      stubs: {
        "add-node": true,
        "delete-node": true,
        "add-link": true
      }
    }
  });

  return { wrapper, model, ui };
}

describe("todo569: dependencyGraphGeometry pure helpers", () => {
  it("computes smooth quadratic Bezier paths for standard and reciprocal links", () => {
    const a = { id: "a", x: 100, y: 200 };
    const b = { id: "b", x: 320, y: 200 };

    const normalPath = computeCurvedLinkPath({ source: a, target: b }, 30, 6);
    expect(normalPath).toMatch(/^M[\d.-]+,[\d.-]+ Q[\d.-]+,[\d.-]+ [\d.-]+,[\d.-]+$/);

    const forwardRecip = computeCurvedLinkPath(
      { source: a, target: b, hasReciprocal: true },
      30,
      6
    );
    const reverseRecip = computeCurvedLinkPath(
      { source: b, target: a, hasReciprocal: true },
      30,
      6
    );

    expect(forwardRecip).toMatch(/^M.* Q.* /);
    expect(reverseRecip).toMatch(/^M.* Q.* /);
    expect(forwardRecip).not.toBe(reverseRecip);
  });

  it("handles self-loops, overlapping circles, and missing coordinates gracefully", () => {
    const a = { id: "a", x: 150, y: 150 };
    const selfLoop = computeCurvedLinkPath({ source: a, target: a }, 30, 6);
    expect(selfLoop).toMatch(/^M[\d.-]+,[\d.-]+ C/);
    expect(selfLoop).not.toContain("NaN");

    const closeA = { id: "c1", x: 100, y: 100 };
    const closeB = { id: "c2", x: 120, y: 105 };
    const shortPath = computeCurvedLinkPath({ source: closeA, target: closeB }, 30, 6);
    expect(shortPath).toMatch(/^M[\d.-]+,[\d.-]+ Q/);
    expect(shortPath).not.toContain("NaN");

    expect(computeCurvedLinkPath({ source: { id: "x" }, target: a })).toBe("");
    expect(computeCurvedLinkPath(null)).toBe("");
  });

  it("classifies Input, Stock, Output, Role, Group, and Unlinked nodes accurately", () => {
    const roleNodes = { orgBenefit: "n-role", effort: "n-effort" };

    expect(resolveNodeRole({ id: "n1", class: "input" }, roleNodes)).toMatchObject({
      key: "input",
      cssClass: "role-input",
      badgeCode: "IN",
      iconPath: ROLE_BADGE_ICON_PATHS.input
    });

    expect(resolveNodeRole({ id: "n2", class: "state" }, roleNodes)).toMatchObject({
      key: "stock",
      cssClass: "role-stock",
      badgeCode: "STK",
      iconPath: ROLE_BADGE_ICON_PATHS.stock
    });

    expect(resolveNodeRole({ id: "n3", class: "output" }, roleNodes)).toMatchObject({
      key: "output",
      cssClass: "role-output",
      badgeCode: "OUT",
      iconPath: ROLE_BADGE_ICON_PATHS.output
    });

    expect(resolveNodeRole({ id: "n-role", class: "output" }, roleNodes)).toMatchObject({
      key: "role",
      cssClass: "role-key",
      badgeCode: "ROLE",
      roleName: "orgBenefit",
      iconPath: ROLE_BADGE_ICON_PATHS.role
    });

    expect(resolveNodeRole({ id: "g1", isNodeGroup: true, class: "group" }, roleNodes)).toMatchObject({
      key: "group",
      cssClass: "role-group",
      badgeCode: "GRP",
      iconPath: ROLE_BADGE_ICON_PATHS.group
    });

    expect(resolveNodeRole({ id: "n4", class: "unlinked" }, roleNodes)).toMatchObject({
      key: "unlinked",
      cssClass: "role-unlinked"
    });
  });

  it("wraps long Latin and CJK labels into bounded pill dimensions and separates overlapping labels", () => {
    const latinWrapped = wrapLabelLines(
      "Community Emergency Volunteer Training Capacity Expansion",
      88,
      3
    );
    expect(latinWrapped.lines.length).toBeLessThanOrEqual(3);
    expect(latinWrapped.lines[latinWrapped.lines.length - 1]).toContain("…");
    expect(latinWrapped.pillWidth).toBeGreaterThanOrEqual(44);
    expect(latinWrapped.pillHeight).toBeGreaterThan(20);

    const cjkWrapped = wrapLabelLines("社區緊急救災志工培訓總量能指標", 88, 3);
    expect(cjkWrapped.lines.length).toBeGreaterThanOrEqual(1);
    expect(cjkWrapped.lines.length).toBeLessThanOrEqual(3);

    expect(
      buildNodeDisplayLabel({ name: "Spending", isSelfBlocking: true, isNew: true, symbolFormula: "" })
    ).toBe("Spending (self-blocking) (new) (no formula)");

    // Overlapping pair separated vertically
    const metrics = {
      a: { pillWidth: 84, pillHeight: 30 },
      b: { pillWidth: 84, pillHeight: 30 },
      c: { pillWidth: 84, pillHeight: 30 }
    };
    const offsets = resolveLabelOverlaps(
      [
        { id: "a", x: 200, y: 200 },
        { id: "b", x: 210, y: 205 },
        { id: "c", x: 520, y: 420 }
      ],
      metrics
    );

    expect(offsets.a).toBeLessThan(0);
    expect(offsets.b).toBeGreaterThan(0);
    expect(Math.abs(200 + offsets.a - (205 + offsets.b))).toBeGreaterThan(22);
    expect(offsets.c).toBe(0);
  });
});

describe("todo569: DependencyGraph.vue Modern Causal Canvas Redesign", () => {
  beforeEach(() => {
    resetFeatureFlags();
  });

  it("replaces 5px straight strokes with 1.5px-2px curved Bezier connectors and sleek arrowheads", () => {
    const nodes = [
      { id: "n1", name: "Donor Outreach", class: "input", symbolFormula: "100", x: 160, y: 220 },
      { id: "n2", name: "Active Volunteers", class: "state", symbolFormula: "n1 * 2", x: 420, y: 220 },
      { id: "n3", name: "Meals Delivered", class: "output", symbolFormula: "n2 * 5", x: 640, y: 260 }
    ];
    const links = [
      { source: "n1", target: "n2", isBlocking: false, isUnused: false, strengthFactor: 1 },
      { source: "n2", target: "n3", isBlocking: true, isUnused: true, strengthFactor: 0.5 }
    ];

    const { wrapper } = mountRedesignedGraph({ nodes, links });
    const vm = wrapper.vm;
    vm.simulation.stop();
    vm.tick();

    const paths = vm.selections.linksLayer.selectAll("path.link").nodes();
    expect(paths).toHaveLength(2);
    for (const p of paths) {
      expect(p.getAttribute("d")).toMatch(/^M[\d.-]+,[\d.-]+ Q[\d.-]+,[\d.-]+ [\d.-]+,[\d.-]+$/);
    }

    const normalLinkEl = paths.find((p) => p.__data__.source.id === "n1");
    const unusedRelaxedLinkEl = paths.find((p) => p.__data__.source.id === "n2");
    expect(normalLinkEl.getAttribute("marker-end")).toBe("url(#end)");
    expect(unusedRelaxedLinkEl.getAttribute("marker-end")).toBe("url(#end-unused-relaxed)");

    // Verify marker definitions exist in <defs> without hardcoded inline fill attributes
    const svg = wrapper.find("svg#dependencyGraph");
    for (const markerId of [
      "end",
      "end-unused",
      "end-relaxed",
      "end-unused-relaxed",
      "end-circularDependency",
      "end-highlight"
    ]) {
      const marker = svg.find(`marker#${markerId}`);
      expect(marker.exists()).toBe(true);
      expect(marker.attributes("fill")).toBeUndefined();
      expect(marker.find("path.graph-marker-path").exists()).toBe(true);
    }

    // Verify SFC CSS replaces 5px stroke-width and removes 2010 pastel hexes
    const sfcSource = fs.readFileSync(
      path.resolve(__dirname, "../../src/components/Model/DependencyGraph.vue"),
      "utf-8"
    );
    expect(sfcSource).not.toContain("stroke-width: 5px");
    expect(sfcSource).not.toContain("#ebc890");
    expect(sfcSource).not.toContain("#aac5d6");
    expect(sfcSource).not.toContain("#d1c4e9");
    expect(sfcSource).not.toContain("#b9df99");
    expect(sfcSource).toContain("stroke-width: 1.75px");
  });

  it("renders glassmorphic factor nodes with role-coded micro-badges and ambient shadow filter", () => {
    const nodes = [
      { id: "n-in", name: "Grant Funding", class: "input", symbolFormula: "500", x: 140, y: 180 },
      { id: "n-stk", name: "Volunteer Pool", class: "state", symbolFormula: "n-in * 0.5", x: 320, y: 220 },
      { id: "n-out", name: "Households Served", class: "output", symbolFormula: "n-stk * 3", x: 520, y: 220 },
      { id: "n-role", name: "Org Benefit", class: "output", symbolFormula: "n-out * 10", x: 640, y: 320 },
      { id: "g-child", name: "Hidden Child", class: "input", symbolFormula: "10", x: 240, y: 400 }
    ];
    const links = [
      { source: "n-in", target: "n-stk", isBlocking: false, isUnused: false, strengthFactor: 1 },
      { source: "n-stk", target: "n-out", isBlocking: false, isUnused: false, strengthFactor: 1 },
      { source: "n-out", target: "n-role", isBlocking: false, isUnused: false, strengthFactor: 1 }
    ];

    const { wrapper } = mountRedesignedGraph({
      nodes,
      links,
      roleNodes: { orgBenefit: "n-role" },
      nodeGroups: [{ id: "grp-1", name: "Operations Group", nodeIds: ["g-child"] }],
      expandedNodeGroups: []
    });
    const vm = wrapper.vm;
    vm.simulation.stop();
    vm.tick();

    const circles = vm.selections.nodesLayer.selectAll("circle.factor-node").nodes();
    expect(circles).toHaveLength(5);

    const roleById = Object.fromEntries(
      circles.map((c) => [c.__data__.id, c.getAttribute("data-role")])
    );
    expect(roleById["n-in"]).toBe("input");
    expect(roleById["n-stk"]).toBe("stock");
    expect(roleById["n-out"]).toBe("output");
    expect(roleById["n-role"]).toBe("role");
    expect(roleById["grp-1"]).toBe("group");

    const badges = vm.selections.badgesLayer.selectAll("g.node-role-badge").nodes();
    expect(badges).toHaveLength(5);
    for (const badge of badges) {
      expect(badge.querySelector("rect.role-badge-pill")).not.toBeNull();
      expect(badge.querySelector("path.role-badge-icon")).not.toBeNull();
    }

    const svg = wrapper.find("svg#dependencyGraph");
    expect(svg.find("filter#graph-node-shadow").exists()).toBe(true);
    for (const gradId of [
      "nodeGradInput",
      "nodeGradStock",
      "nodeGradOutput",
      "nodeGradRole",
      "nodeGradGroup"
    ]) {
      expect(svg.find(`linearGradient#${gradId}`).exists()).toBe(true);
    }
  });

  it("renders crisp sans-serif label pills, prevents unhandled overlaps, and keeps stray nodes hidden", () => {
    const nodes = [
      { id: "n1", name: "Community Food Supply", class: "input", symbolFormula: "50", x: 250, y: 250 },
      { id: "n2", name: "Emergency Dispatch Rate", class: "output", symbolFormula: "n1 * 2", x: 254, y: 254 },
      { id: "n3", name: "Unpositioned Node", class: "unlinked", symbolFormula: "1" }
    ];

    const { wrapper } = mountRedesignedGraph({ nodes });
    const vm = wrapper.vm;
    vm.simulation.stop();

    // Ensure exact coordinates for deterministic overlap check
    vm.d3Data.nodes[0].x = 250;
    vm.d3Data.nodes[0].y = 250;
    vm.d3Data.nodes[1].x = 254;
    vm.d3Data.nodes[1].y = 254;
    delete vm.d3Data.nodes[2].x;
    delete vm.d3Data.nodes[2].y;

    vm.updateNodeClassAndText(false);
    vm.tick();

    const groups = vm.selections.labelsLayer.selectAll("g.node-label-group").nodes();
    const pills = vm.selections.labelsLayer.selectAll("rect.node-label-pill").nodes();
    const texts = vm.selections.labelsLayer.selectAll("text.node-label").nodes();
    expect(groups).toHaveLength(3);
    expect(pills).toHaveLength(3);
    expect(texts).toHaveLength(3);

    // Colliding pills n1 & n2 anchor their group on circle center and share a bounded g.node-label-content offset
    expect(groups[0].getAttribute("transform")).toBe("translate(250,250)");
    expect(groups[1].getAttribute("transform")).toBe("translate(254,254)");
    const off1 = Number(groups[0].getAttribute("data-offset-y"));
    const off2 = Number(groups[1].getAttribute("data-offset-y"));
    expect(off1).toBeLessThan(0);
    expect(off2).toBeGreaterThan(0);
    expect(Math.abs(off1)).toBeLessThanOrEqual(12);
    expect(Math.abs(off2)).toBeLessThanOrEqual(12);
    expect(pills[0].parentElement).toBe(texts[0].parentElement);
    expect(pills[0].parentElement.getAttribute("transform")).toBe(`translate(0,${off1})`);
    expect(pills[1].parentElement).toBe(texts[1].parentElement);
    expect(pills[1].parentElement.getAttribute("transform")).toBe(`translate(0,${off2})`);
    expect(groups[0].querySelector("line.node-label-leader").style.opacity).toBe("1");
    expect(groups[1].querySelector("line.node-label-leader").style.opacity).toBe("1");

    // Unpositioned stray node remains offscreen with opacity 0
    expect(groups[2].getAttribute("transform")).toBe("translate(-9999,-9999)");
    expect(groups[2].style.opacity).toBe("0");
  });

  it("distinguishes circular dependency feedback loops with amber glow filter and marker", () => {
    const nodes = [
      { id: "loop-a", name: "Trust", class: "state", symbolFormula: "loop-b + 1", x: 220, y: 260 },
      { id: "loop-b", name: "Participation", class: "state", symbolFormula: "loop-a * 0.9", x: 420, y: 260 },
      { id: "other", name: "Baseline", class: "input", symbolFormula: "10", x: 600, y: 400 }
    ];
    const links = [
      { source: "loop-a", target: "loop-b", isBlocking: false, isUnused: false, strengthFactor: 1 },
      { source: "loop-b", target: "loop-a", isBlocking: false, isUnused: false, strengthFactor: 1 },
      { source: "other", target: "loop-a", isBlocking: false, isUnused: false, strengthFactor: 1 }
    ];

    const { wrapper } = mountRedesignedGraph({
      nodes,
      links,
      circularNodeIds: ["loop-a", "loop-b"]
    });
    const vm = wrapper.vm;
    vm.simulation.stop();
    vm.tick();

    expect(wrapper.find("svg#dependencyGraph filter#graph-amber-glow").exists()).toBe(true);

    const circularNodes = vm.selections.nodesLayer
      .selectAll("circle.inCircularDependency")
      .nodes();
    expect(circularNodes).toHaveLength(2);

    const circularLinks = vm.selections.linksLayer
      .selectAll("path.link.inCircularDependency")
      .nodes();
    expect(circularLinks).toHaveLength(2);
    for (const linkEl of circularLinks) {
      expect(linkEl.getAttribute("marker-end")).toBe("url(#end-circularDependency)");
    }
  });

  it("integrates dot-matrix canvas background synced with zoom/pan and reacts seamlessly to light/dark themes", () => {
    const nodes = [
      { id: "n1", name: "Factor A", class: "input", symbolFormula: "10", x: 200, y: 200 }
    ];

    // Light mode
    const lightMount = mountRedesignedGraph({ nodes, dark: false, locale: "en-us" });
    const lightRoot = lightMount.wrapper.find(".dependency-graph-container");
    expect(lightRoot.attributes("data-theme")).toBe("light");
    expect(lightRoot.classes()).not.toContain("is-dark");
    expect(lightMount.wrapper.find("pattern#graph-dot-matrix").exists()).toBe(true);
    expect(lightMount.wrapper.find("rect.graph-canvas-bg").exists()).toBe(true);

    // Sync zoom/pan transform to both viewport and dot-matrix pattern
    const mockTransform = "translate(42,18) scale(1.25)";
    lightMount.wrapper.vm.zoomed({ transform: mockTransform });
    expect(lightMount.wrapper.vm.selections.graph.attr("transform")).toBe(mockTransform);
    expect(lightMount.wrapper.vm.selections.dotPattern.attr("patternTransform")).toBe(
      mockTransform
    );

    // Legend localized in English
    const legendEn = lightMount.wrapper.find(".graph-legend");
    expect(legendEn.exists()).toBe(true);
    expect(legendEn.text()).toContain("Input");
    expect(legendEn.text()).toContain("Stock");
    expect(legendEn.text()).toContain("Output");
    expect(legendEn.text()).toContain("Role");
    expect(legendEn.text()).toContain("Feedback loop");

    // Dark mode & Traditional Chinese locale
    const darkMount = mountRedesignedGraph({ nodes, dark: true, locale: "zh-tw" });
    const darkRoot = darkMount.wrapper.find(".dependency-graph-container");
    expect(darkRoot.attributes("data-theme")).toBe("dark");
    expect(darkRoot.classes()).toContain("is-dark");
    expect(darkMount.wrapper.vm.isDarkMode).toBe(true);

    const legendZh = darkMount.wrapper.find(".graph-legend");
    expect(legendZh.text()).toContain("輸入因素");
    expect(legendZh.text()).toContain("回饋迴圈");
  });
});
