import { describe, it, expect, beforeEach } from "vitest";
import { mount } from "@vue/test-utils";
import * as All from "quasar";
import { createPinia, setActivePinia } from "pinia";
import { createI18n } from "vue-i18n";
import messages from "@/i18n";
import { useModelStore } from "@/store/store-model";
import { useUiStore } from "@/store/store-ui";
import { resetFeatureFlags } from "@/utils/featureFlags";
import DependencyGraph from "@/components/Model/DependencyGraph.vue";
import {
  LABEL_FONT_SIZE_PX,
  LABEL_LINE_HEIGHT_PX,
  LABEL_PILL_PADDING_Y_PX,
  LABEL_OVERLAP_MAX_OFFSET_PX,
  computeLabelLineOffsets,
  wrapLabelLines,
  resolveLabelOverlaps
} from "@/utils/dependencyGraphGeometry";
import { E2E_MODEL_ID, buildE2eSeedPlan } from "../../scripts/e2eSeedPlan.mjs";

const { Quasar } = All;
const components = Object.fromEntries(
  Object.entries(All).filter(([, v]) => v && v.name && typeof v.setup === "function")
);

function mountGraph({ nodes = [], roleNodes = {} } = {}) {
  const store = createPinia();
  setActivePinia(store);

  const model = useModelStore(store);
  model.$patch({
    currentModel: {
      id: "model-label-alignment",
      name: "Label Alignment Model",
      orgId: "org-1",
      roleNodes,
      nodeGroups: [],
      relaxedLinks: []
    },
    nodes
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
    expandedNodeGroups: [],
    circularNodeIds: [],
    uiNodeChanged: false,
    uiNodeChangedFields: []
  });
  ui.setSelectedNodeId = (id) => {
    ui.selectedNodeId = id;
  };
  ui.setSelectedNodeGroupId = (id) => {
    ui.selectedNodeGroupId = id;
  };

  return mount(DependencyGraph, {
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
        createI18n({ legacy: true, locale: "en-us", messages })
      ],
      mocks: {
        $q: {
          dark: { isActive: false },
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
}

describe("todo647: Factor label alignment, optical centering, and tick stability", () => {
  beforeEach(() => {
    resetFeatureFlags();
  });

  it("shares a single line-height constant and computes symmetric optical line offsets for 1, 2, and 3 lines", () => {
    expect(LABEL_FONT_SIZE_PX).toBe(11);
    expect(LABEL_LINE_HEIGHT_PX).toBe(14);
    expect(LABEL_PILL_PADDING_Y_PX).toBe(8);
    expect(LABEL_OVERLAP_MAX_OFFSET_PX).toBe(12);

    expect(computeLabelLineOffsets(1)).toEqual([0]);
    expect(computeLabelLineOffsets(2)).toEqual([-7, 7]);
    expect(computeLabelLineOffsets(3)).toEqual([-14, 0, 14]);

    const oneLine = wrapLabelLines("Volunteers", 88, 3);
    const twoLine = wrapLabelLines("Operational Readiness", 88, 3);
    const threeLine = wrapLabelLines(
      "Community Emergency Relief Distribution Capacity",
      88,
      3
    );

    expect(oneLine.lines).toHaveLength(1);
    expect(twoLine.lines).toHaveLength(2);
    expect(threeLine.lines).toHaveLength(3);

    for (const metric of [oneLine, twoLine, threeLine]) {
      expect(metric.lineHeight).toBe(LABEL_LINE_HEIGHT_PX);
      expect(metric.pillHeight).toBe(
        metric.lines.length * LABEL_LINE_HEIGHT_PX + LABEL_PILL_PADDING_Y_PX
      );
      expect(metric.lineOffsets).toEqual(
        computeLabelLineOffsets(metric.lines.length, LABEL_LINE_HEIGHT_PX)
      );
    }

    const wrapper = mountGraph({
      nodes: [
        { id: "n1", name: "Volunteers", class: "input", symbolFormula: "50", x: 140, y: 200 },
        { id: "n2", name: "Operational Readiness", class: "input", symbolFormula: "100", x: 340, y: 200 },
        {
          id: "n3",
          name: "Community Emergency Relief Distribution Capacity",
          class: "output",
          symbolFormula: "n1 + n2",
          x: 540,
          y: 200
        }
      ]
    });
    const vm = wrapper.vm;
    vm.simulation.stop();
    vm.updateNodeClassAndText(false);
    vm.tick();

    const groups = vm.selections.labelsLayer.selectAll("g.node-label-group").nodes();
    expect(groups).toHaveLength(3);

    groups.forEach((group, idx) => {
      const content = group.querySelector("g.node-label-content");
      const pill = group.querySelector("rect.node-label-pill");
      const text = group.querySelector("text.node-label");
      const tspans = Array.from(text.querySelectorAll("tspan"));

      expect(content).not.toBeNull();
      expect(pill.parentElement).toBe(content);
      expect(text.parentElement).toBe(content);
      expect(pill.getAttribute("transform")).toBeNull();
      expect(text.getAttribute("transform")).toBeNull();
      expect(text.getAttribute("dominant-baseline")).toBe("central");

      const expectedLines = idx + 1;
      expect(tspans).toHaveLength(expectedLines);
      const expectedOffsets = computeLabelLineOffsets(expectedLines, LABEL_LINE_HEIGHT_PX);
      tspans.forEach((tspan, lineIdx) => {
        expect(Number(tspan.getAttribute("y"))).toBe(expectedOffsets[lineIdx]);
        expect(tspan.getAttribute("dy")).toBeNull();
        expect(tspan.getAttribute("dominant-baseline")).toBe("central");
      });

      const pillY = Number(pill.getAttribute("y"));
      const pillHeight = Number(pill.getAttribute("height"));
      expect(pillY).toBe(-pillHeight / 2);
      expect(pillHeight).toBe(expectedLines * LABEL_LINE_HEIGHT_PX + LABEL_PILL_PADDING_Y_PX);
    });
  });

  it("anchors pill and text to the exact circle center via a single unified group", () => {
    const wrapper = mountGraph({
      nodes: [
        { id: "f1", name: "Volunteers", class: "input", symbolFormula: "10", x: 245, y: 315 }
      ]
    });
    const vm = wrapper.vm;
    vm.simulation.stop();
    vm.d3Data.nodes[0].x = 245;
    vm.d3Data.nodes[0].y = 315;
    vm.updateNodeClassAndText(false);
    vm.tick();

    const circle = vm.selections.nodesLayer.select("circle.factor-node[data-node-id='f1']").node();
    const group = vm.selections.labelsLayer.select("g.node-label-group[data-node-id='f1']").node();
    const content = group.querySelector("g.node-label-content");
    const pill = group.querySelector("rect.node-label-pill");
    const text = group.querySelector("text.node-label");

    expect(circle.getAttribute("transform")).toBe("translate(245,315)");
    expect(group.getAttribute("transform")).toBe("translate(245,315)");
    expect(group.getAttribute("data-offset-y")).toBe("0");
    expect(content.getAttribute("transform")).toBe("translate(0,0)");
    expect(pill.getAttribute("x")).toBe(String(-Number(pill.getAttribute("width")) / 2));
    expect(pill.getAttribute("y")).toBe(String(-Number(pill.getAttribute("height")) / 2));
    expect(text.getAttribute("x")).toBe("0");
    expect(text.getAttribute("y")).toBe("0");
  });

  it("does not recompute or change label offsets across consecutive simulation ticks even when nodes cross vertically", () => {
    const wrapper = mountGraph({
      nodes: [
        { id: "a", name: "Operational Readiness", class: "input", symbolFormula: "1", x: 300, y: 200 },
        { id: "b", name: "Annual Program Budget", class: "input", symbolFormula: "2", x: 302, y: 208 }
      ]
    });
    const vm = wrapper.vm;
    vm.simulation.stop();
    vm.updateNodeClassAndText(false, undefined, { deferOverlapResolution: true });

    const observedOffsets = [];
    const positions = [
      { ay: 190, by: 210 },
      { ay: 200, by: 202 },
      { ay: 208, by: 196 },
      { ay: 215, by: 190 }
    ];

    for (const pos of positions) {
      vm.d3Data.nodes[0].y = pos.ay;
      vm.d3Data.nodes[1].y = pos.by;
      vm.tick();

      const groups = vm.selections.labelsLayer.selectAll("g.node-label-group").nodes();
      observedOffsets.push(
        groups.map((g) => ({
          id: g.getAttribute("data-node-id"),
          offY: g.getAttribute("data-offset-y"),
          contentTransform: g.querySelector("g.node-label-content").getAttribute("transform"),
          groupTransform: g.getAttribute("transform")
        }))
      );
    }

    expect(observedOffsets[0][0].groupTransform).toBe("translate(300,190)");
    expect(observedOffsets[3][0].groupTransform).toBe("translate(300,215)");
    for (let i = 1; i < observedOffsets.length; i++) {
      for (let j = 0; j < observedOffsets[i].length; j++) {
        expect(observedOffsets[i][j].offY).toBe(observedOffsets[0][j].offY);
        expect(observedOffsets[i][j].contentTransform).toBe(
          observedOffsets[0][j].contentTransform
        );
      }
    }
    expect(vm.selections.svg.attr("data-tick-count")).toBe(String(positions.length));
  });

  it("settles the seeded model cleanly with 1-, 2-, and 3-line labels centered at offset 0 and leaders hidden", () => {
    const seedEntries = buildE2eSeedPlan({
      viewer: { uid: "u-viewer", email: "viewer@demo-mipa.local" },
      cfo: { uid: "u-cfo", email: "cfo@demo-mipa.local" },
      funder: { uid: "u-funder", email: "funder@demo-mipa.local" }
    });
    const nodePrefix = `models/${E2E_MODEL_ID}/nodes/`;
    const seededNodes = seedEntries
      .filter((entry) => entry.path.startsWith(nodePrefix))
      .map((entry) => entry.data);
    const modelDoc = seedEntries.find((entry) => entry.path === `models/${E2E_MODEL_ID}`).data;

    expect(seededNodes).toHaveLength(5);

    const nodeOrderings = [
      seededNodes,
      [...seededNodes].sort((a, b) => a.id.localeCompare(b.id))
    ];

    for (const orderedNodes of nodeOrderings) {
      const wrapper = mountGraph({
        nodes: orderedNodes,
        roleNodes: modelDoc.roleNodes || {}
      });
      const vm = wrapper.vm;
      vm.simulation.stop();

      // Run simulation deterministically until alpha decays below alphaMin (end event fires)
      while (vm.simulation.alpha() >= vm.simulation.alphaMin()) {
        vm.simulation.tick();
        vm.tick();
      }
      vm.refreshLabelOverlaps();

      expect(vm.selections.svg.attr("data-settled")).toBe("true");

      const lineCounts = new Set();
      const groups = vm.selections.labelsLayer.selectAll("g.node-label-group").nodes();
      expect(groups).toHaveLength(5);

      for (const group of groups) {
        const nodeId = group.getAttribute("data-node-id");
        const circle = vm.selections.nodesLayer
          .select(`circle.factor-node[data-node-id='${nodeId}']`)
          .node();
        const content = group.querySelector("g.node-label-content");
        const leader = group.querySelector("line.node-label-leader");
        const tspans = group.querySelectorAll("text.node-label tspan");
        lineCounts.add(tspans.length);

        expect(group.getAttribute("transform")).toBe(circle.getAttribute("transform"));
        expect(Number(group.getAttribute("data-offset-y"))).toBe(0);
        expect(content.getAttribute("transform")).toBe("translate(0,0)");
        expect(leader.style.display).toBe("none");
        expect(leader.style.opacity).toBe("0");
      }

      expect(lineCounts.has(1)).toBe(true);
      expect(lineCounts.has(2)).toBe(true);
      expect(lineCounts.has(3)).toBe(true);
      wrapper.unmount();
    }
  });

  it("bounds overlap separation to stay attached to its factor circle with a short leader and keeps end.labelOverlaps active after savePositions", () => {
    const offsets = resolveLabelOverlaps(
      [
        { id: "a", x: 250, y: 250 },
        { id: "b", x: 254, y: 254 }
      ],
      {
        a: { pillWidth: 92, pillHeight: 36 },
        b: { pillWidth: 92, pillHeight: 36 }
      }
    );
    expect(Math.abs(offsets.a)).toBeLessThanOrEqual(LABEL_OVERLAP_MAX_OFFSET_PX);
    expect(Math.abs(offsets.b)).toBeLessThanOrEqual(LABEL_OVERLAP_MAX_OFFSET_PX);
    expect(offsets.a).toBe(-12);
    expect(offsets.b).toBe(12);

    const wrapper = mountGraph({
      nodes: [
        { id: "a", name: "Operational Readiness", class: "input", symbolFormula: "1", x: 250, y: 250 },
        { id: "b", name: "Annual Program Budget", class: "input", symbolFormula: "2", x: 254, y: 254 }
      ]
    });
    const vm = wrapper.vm;
    vm.simulation.stop();

    // Verify namespaced end.savePositions cleanup does not detach end.labelOverlaps
    expect(typeof vm.simulation.on("end.labelOverlaps")).toBe("function");
    vm.savePositions();
    expect(typeof vm.simulation.on("end.labelOverlaps")).toBe("function");

    vm.d3Data.nodes[0].x = 250;
    vm.d3Data.nodes[0].y = 250;
    vm.d3Data.nodes[1].x = 254;
    vm.d3Data.nodes[1].y = 254;
    vm.tick();
    vm.refreshLabelOverlaps();

    const groups = vm.selections.labelsLayer.selectAll("g.node-label-group").nodes();
    for (const group of groups) {
      const offY = Number(group.getAttribute("data-offset-y"));
      const leader = group.querySelector("line.node-label-leader");
      expect(Math.abs(offY)).toBeGreaterThan(0);
      expect(Math.abs(offY)).toBeLessThanOrEqual(LABEL_OVERLAP_MAX_OFFSET_PX);
      expect(leader.getAttribute("x1")).toBe("0");
      expect(leader.getAttribute("y1")).toBe("0");
      expect(leader.getAttribute("x2")).toBe("0");
      expect(Number(leader.getAttribute("y2"))).toBe(offY);
      expect(leader.style.opacity).toBe("1");
      expect(leader.style.display).not.toBe("none");
    }
  });

  it("defers overlap resolution during mid-simulation watcher updates until refreshLabelOverlaps runs", () => {
    const wrapper = mountGraph({
      nodes: [
        { id: "a", name: "Operational Readiness", class: "input", symbolFormula: "1", x: 250, y: 250 },
        { id: "b", name: "Annual Program Budget", class: "input", symbolFormula: "2", x: 254, y: 254 }
      ]
    });
    const vm = wrapper.vm;
    vm.simulation.stop();

    // Simulate active mid-flight simulation state with overlapping nodes
    vm.d3Data.nodes[0].x = 250;
    vm.d3Data.nodes[0].y = 250;
    vm.d3Data.nodes[1].x = 254;
    vm.d3Data.nodes[1].y = 254;
    vm.simulation.alpha(0.8);
    vm.isSimulationRunning = true;
    vm.labelOffsetsById = {};
    vm.selections.svg.attr("data-settled", "false");

    // Mimic roleNodesMap / nodeClick and selectedNodeGroup watchers firing mid-simulation
    vm.updateNodeClassAndText(false);
    expect(vm.selections.svg.attr("data-settled")).toBe("false");
    for (const group of vm.selections.labelsLayer.selectAll("g.node-label-group").nodes()) {
      expect(group.getAttribute("data-offset-y")).toBe("0");
    }

    vm.updateNodeClassAndText(true, 0.001);
    expect(vm.selections.svg.attr("data-settled")).toBe("false");
    for (const group of vm.selections.labelsLayer.selectAll("g.node-label-group").nodes()) {
      expect(group.getAttribute("data-offset-y")).toBe("0");
    }

    // Once simulation settles, refreshLabelOverlaps clears running flag and applies bounded offsets
    vm.refreshLabelOverlaps();
    expect(vm.isSimulationRunning).toBe(false);
    expect(vm.selections.svg.attr("data-settled")).toBe("true");
    for (const group of vm.selections.labelsLayer.selectAll("g.node-label-group").nodes()) {
      const offY = Number(group.getAttribute("data-offset-y"));
      const leader = group.querySelector("line.node-label-leader");
      expect(Math.abs(offY)).toBeGreaterThan(0);
      expect(Math.abs(offY)).toBeLessThanOrEqual(LABEL_OVERLAP_MAX_OFFSET_PX);
      expect(leader.style.opacity).toBe("1");
      expect(leader.style.display).not.toBe("none");
    }
    wrapper.unmount();
  });

  it("clears isSimulationRunning in refreshLabelOverlaps even if selections.graph is not yet ready", () => {
    const wrapper = mountGraph({
      nodes: [
        { id: "a", name: "Operational Readiness", class: "input", symbolFormula: "1", x: 250, y: 250 }
      ]
    });
    const vm = wrapper.vm;
    vm.simulation.stop();

    const savedGraph = vm.selections.graph;
    vm.isSimulationRunning = true;
    vm.selections.graph = null;

    vm.refreshLabelOverlaps();
    expect(vm.isSimulationRunning).toBe(false);

    vm.selections.graph = savedGraph;
    wrapper.unmount();
  });

  it("resets settled overlap offsets before updateForces restarts the simulation so ticks stay invariant", () => {
    const wrapper = mountGraph({
      nodes: [
        { id: "a", name: "Operational Readiness", class: "input", symbolFormula: "1", x: 250, y: 250 },
        { id: "b", name: "Annual Program Budget", class: "input", symbolFormula: "2", x: 254, y: 254 }
      ]
    });
    const vm = wrapper.vm;
    vm.simulation.stop();

    vm.d3Data.nodes[0].x = 250;
    vm.d3Data.nodes[0].y = 250;
    vm.d3Data.nodes[1].x = 254;
    vm.d3Data.nodes[1].y = 254;
    vm.tick();
    vm.refreshLabelOverlaps();

    expect(vm.selections.svg.attr("data-settled")).toBe("true");
    for (const group of vm.selections.labelsLayer.selectAll("g.node-label-group").nodes()) {
      const offY = Number(group.getAttribute("data-offset-y"));
      const leader = group.querySelector("line.node-label-leader");
      expect(Math.abs(offY)).toBe(LABEL_OVERLAP_MAX_OFFSET_PX);
      expect(leader.style.opacity).toBe("1");
    }

    // Restart via updateForces and freeze timer immediately while keeping active-simulation state
    vm.updateForces();
    expect(vm.isSimulationRunning).toBe(true);
    expect(vm.selections.svg.attr("data-settled")).toBe("false");
    vm.simulation.stop();
    vm.isSimulationRunning = true;

    for (const group of vm.selections.labelsLayer.selectAll("g.node-label-group").nodes()) {
      const content = group.querySelector("g.node-label-content");
      const leader = group.querySelector("line.node-label-leader");
      expect(group.getAttribute("data-offset-y")).toBe("0");
      expect(content.getAttribute("transform")).toBe("translate(0,0)");
      expect(leader.style.display).toBe("none");
      expect(leader.style.opacity).toBe("0");
    }

    vm.tick();
    vm.updateNodeClassAndText(false);
    vm.tick();

    for (const group of vm.selections.labelsLayer.selectAll("g.node-label-group").nodes()) {
      const content = group.querySelector("g.node-label-content");
      expect(group.getAttribute("data-offset-y")).toBe("0");
      expect(content.getAttribute("transform")).toBe("translate(0,0)");
    }

    vm.refreshLabelOverlaps();
    expect(vm.isSimulationRunning).toBe(false);
    expect(vm.selections.svg.attr("data-settled")).toBe("true");
    for (const group of vm.selections.labelsLayer.selectAll("g.node-label-group").nodes()) {
      const offY = Number(group.getAttribute("data-offset-y"));
      const leader = group.querySelector("line.node-label-leader");
      expect(Math.abs(offY)).toBeGreaterThan(0);
      expect(Math.abs(offY)).toBeLessThanOrEqual(LABEL_OVERLAP_MAX_OFFSET_PX);
      expect(leader.style.opacity).toBe("1");
    }
    wrapper.unmount();
  });
});
