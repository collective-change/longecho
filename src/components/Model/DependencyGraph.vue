<template>
  <div
    class="dependency-graph-container full-width full-height"
    :class="{ 'is-dark': isDarkMode, 'graph-redesign': useModernGraph }"
    :data-theme="isDarkMode ? 'dark' : 'light'"
    style="position: relative; max-width: 100%; overflow: hidden;"
  >
    <!-- Floating Graph Controls Toolbar -->
    <div class="graph-floating-toolbar glass-panel print-hide" style="top: 12px; left: 12px">
      <q-btn
        v-if="!readOnly"
        @click="
          showAddNode = true;
          addNodeProps.newNodeRole = '';
        "
        color="primary"
        icon="add"
        no-caps
        unelevated
        dense
        class="q-px-sm"
        :label="$t('Add factor')"
      />
      <q-select
        :label="$t('Find a factor')"
        v-model="nodeToSearch"
        @filter="filterFn"
        @filter-abort="abortFilterFn"
        :options="filteredNodeOptions"
        @update:model-value="
          (nodeId) => {
            searchNodeId(nodeId);
          }
        "
        emit-value
        map-options
        outlined
        use-input
        hide-selected
        fill-input
        dense
        options-dense
        style="width: 200px"
        :bg-color="isDarkMode ? 'dark' : 'white'"
        :dark="isDarkMode"
      />
      <q-separator vertical class="q-mx-xs" />
      <q-btn
        flat
        round
        dense
        size="sm"
        icon="zoom_in"
        :color="isDarkMode ? 'grey-3' : 'grey-8'"
        :aria-label="$t('zoomIn')"
        @click="zoomIn"
      >
        <q-tooltip>{{ $t("zoomIn") }}</q-tooltip>
      </q-btn>
      <q-btn
        flat
        round
        dense
        size="sm"
        icon="zoom_out"
        :color="isDarkMode ? 'grey-3' : 'grey-8'"
        :aria-label="$t('zoomOut')"
        @click="zoomOut"
      >
        <q-tooltip>{{ $t("zoomOut") }}</q-tooltip>
      </q-btn>
      <q-btn
        flat
        round
        dense
        size="sm"
        icon="filter_center_focus"
        :color="isDarkMode ? 'grey-3' : 'grey-8'"
        :aria-label="$t('resetZoom')"
        @click="resetZoom"
      >
        <q-tooltip>{{ $t("resetZoom") }}</q-tooltip>
      </q-btn>
      <q-separator vertical class="q-mx-xs" />
      <q-btn
        flat
        round
        dense
        size="sm"
        :icon="showWorldFactors ? 'public' : 'public_off'"
        :color="showWorldFactors ? 'primary' : (isDarkMode ? 'grey-4' : 'grey-7')"
        :aria-label="showWorldFactors ? $t('hideWorldFactors') : $t('showWorldFactors')"
        @click="toggleShowWorldFactors"
      >
        <q-tooltip>{{ showWorldFactors ? $t("hideWorldFactors") : $t("showWorldFactors") }}</q-tooltip>
      </q-btn>
    </div>

    <svg
      id="dependencyGraph"
      class="dependency-graph-svg"
      :viewBox="`0 0 ${svgWidth} ${svgHeight}`"
      preserveAspectRatio="xMinYMid meet"
      :width="svgWidth"
      :height="svgHeight"
      style="width: 100%; max-width: 100%; height: auto; display: block; border: black; border-style: solid; border-width: 0px; overflow: hidden"
    />

    <!-- Role & Feedback Loop Legend Pill -->
    <div
      class="graph-legend glass-panel print-hide"
      role="region"
      :aria-label="$t('graphLegendAria')"
    >
      <span class="graph-legend-item">
        <span class="graph-legend-dot legend-input" />
        <span>{{ $t("graphRoleInput") }}</span>
      </span>
      <span class="graph-legend-item">
        <span class="graph-legend-dot legend-stock" />
        <span>{{ $t("graphRoleStock") }}</span>
      </span>
      <span class="graph-legend-item">
        <span class="graph-legend-dot legend-output" />
        <span>{{ $t("graphRoleOutput") }}</span>
      </span>
      <span class="graph-legend-item">
        <span class="graph-legend-dot legend-role" />
        <span>{{ $t("graphRoleKey") }}</span>
      </span>
      <span class="graph-legend-item">
        <span class="graph-legend-dot legend-circular" />
        <span>{{ $t("graphFeedbackLoop") }}</span>
      </span>
    </div>
    <q-dialog v-model="showAddNode">
      <add-node
        :sourceNodeId="addNodeProps.sourceNodeId"
        :newNodeRole="addNodeProps.newNodeRole"
        @close="showAddNode = false"
      />
    </q-dialog>
    <q-dialog v-model="showDeleteNode">
      <delete-node :node="selectedNode" @close="showDeleteNode = false" />
    </q-dialog>
    <q-dialog v-model="showAddLink">
      <add-link
        :sourceNodeId="selectedNodeId"
        :linkToSubmit="linkToSubmit"
        @close="showAddLink = false"
      />
    </q-dialog>
  </div>
</template>

<script>
import { pickState, pickActions } from "@/store/pinia-helpers";
import { useModelStore } from "@/store/store-model";
import { useUiStore } from "@/store/store-ui";
import * as d3 from "d3";
import * as sizeof from "object-sizeof";
import idb from "@/api/idb";
import { responsify } from "@/utils/util-responsify-svg";
import { sleep } from "@/utils/util-sleep";
import { firebaseApp, firebaseDb, firebaseAuth } from "@/boot/firebase";
import {
  getNodeLinkEndPoints,
  getDistance,
} from "@/utils/util-getNodeLinkEndPoints";
import { showErrorMessage } from "@/utils/util-show-error-message";
import AddNode from "@/components/Model/Modals/AddNode.vue";
import DeleteNode from "@/components/Model/Modals/DeleteNode.vue";
import AddLink from "@/components/Model/Modals/AddLink.vue";
import { isWorldFactor } from "@/utils/worldModel";
import { isFeatureEnabled } from "@/utils/featureFlags";
import {
  computeCurvedLinkPath,
  resolveNodeRole,
  buildNodeDisplayLabel,
  wrapLabelLines,
  resolveLabelOverlaps,
  LABEL_LINE_HEIGHT_PX,
  computeLabelLineOffsets
} from "@/utils/dependencyGraphGeometry";

// based on https://bl.ocks.org/agnjunio/fd86583e176ecd94d37f3d2de3a56814

var nodeRadius = 30;
const svgWidth = 800;
const svgHeight = 600;
var dragStartTime, dragEndTime;

export default {
  name: "dependency-graph",
  components: {
    "add-node": AddNode,
    "delete-node": DeleteNode,
    "add-link": AddLink,
  },
  props: ["initialCirclePositions", "readOnly"],
  data() {
    return {
      showAddNode: false,
      showDeleteNode: false,
      showAddLink: false,
      showWorldFactors: false,
      nodeToSearch: null,
      filteredNodeOptions: [],
      linkTargetType: "",
      svgWidth: svgWidth,
      svgHeight: svgHeight,
      selections: {},
      d3Data: {
        nodes: [],
        links: [],
      },
      simulation: null,
      iterationCount: 0,
      isRampingForces: false,
      rampDuration: 50,
      forceProperties: {
        gravity: {
          strength: 80,
          distanceMin: 1,
          distanceMax: 1000,
        },
        charge: {
          strength: -200,
          distanceMin: 1,
          distanceMax: 400,
        },
        collide: {
          strength: 0.7,
          iterations: 1,
          //radius: nodeRadius
        },
        forceX: {
          strength: 0.03,
          x: svgWidth / 2,
        },
        forceY: {
          strength: 0.03,
          y: svgHeight / 2,
        },
        link: {
          distance: 90,
          strength: 1,
          iterations: 1,
        },
      },
      addNodeProps: {
        sourceNodeId: "",
        newNodeRole: "",
      },
      linkToSubmit: {
        sourceNodeId: "",
        targetNodeId: "",
        targetType: "",
        //type: ""
      },
      selectedNodeGroup: null,
      lastClickType: null,
      labelMetricsById: {},
      labelOffsetsById: {},
      isSimulationRunning: false,
    };
  },

  computed: {
    ...pickState(useUiStore, [
      "selectedNodeId",
      "selectedNodeGroupId",
      "uiNodeChanged",
      "uiNodeChangedFields",
      "circularNodeIds",
    ]),
    ...pickState(useModelStore, { nodes: "nodesList", links: "links" }),
    ...pickState(useModelStore, ["currentModel"]),
    isDarkMode() {
      return Boolean(this.$q && this.$q.dark && this.$q.dark.isActive);
    },
    useModernGraph() {
      return isFeatureEnabled(
        "dependencyGraphRedesign",
        { orgId: this.currentModel && this.currentModel.orgId },
        true
      );
    },
    roleNodesMap() {
      return (this.currentModel && this.currentModel.roleNodes) || {};
    },
    /*debugLinks() {
      return this.d3Data.links.map(link => {
        return { source: link.source.id, target: link.target.id };
      });
    },*/
    nodeOptions() {
      return this.nodes
        .filter((node) => this.showWorldFactors || !isWorldFactor(node))
        .map((node) => {
          return { label: node.name, value: node.id };
        });
    },
    expandedNodeGroups: {
      get() {
        return useUiStore(this.$pinia).expandedNodeGroups;
      },
      set(value) {
        useUiStore(this.$pinia).setExpandedNodeGroups(value);
      },
    },
    selectedNode() {
      let that = this;
      return this.nodes.find(function (node) {
        return node.id == that.selectedNodeId;
      });
    },

    nodeGroups() {
      if (this.currentModel) return this.currentModel.nodeGroups;
      else return null;
    },

    storeData() {
      return { nodes: this.nodes, links: this.links };
    },
  },

  created() {
    this.simulation = d3
      .forceSimulation()
      .force(
        "link",
        d3.forceLink().id(function (d) {
          return d.id;
        })
      )
      .force("gravity", d3.forceManyBody())
      .force("charge", d3.forceManyBody())
      .force("collide", d3.forceCollide())
      .force("center", d3.forceCenter(this.svgWidth / 2, this.svgHeight / 2))
      .force("forceX", d3.forceX())
      .force("forceY", d3.forceY())
      .alphaMin(0.001)
      .alphaDecay(0.0667457) //about 100 iterations
      .alphaTarget(0)
      .velocityDecay(0.1)
      .on("tick", this.tick)
      .on("end.labelOverlaps", this.refreshLabelOverlaps);
    const origRestart = this.simulation.restart.bind(this.simulation);
    const origStop = this.simulation.stop.bind(this.simulation);
    this.simulation.restart = () => {
      this.isSimulationRunning = true;
      return origRestart();
    };
    this.simulation.stop = () => {
      this.isSimulationRunning = false;
      return origStop();
    };
    // Call first time to setup default values
    this.updateForces();

    //compose option values first, so we don't need to wait
    //for filteredNodeOptions to compute, which results in q-select
    //displaying option value instead of option label.
    this.filteredNodeOptions = this.nodeOptions;
  },

  async mounted() {
    //set up svg
    this.selections.svg = d3.select(
      this.$el.querySelector("svg#dependencyGraph")
    );
    const svg = this.selections.svg;

    svg
      .attr("width", this.svgWidth)
      .attr("height", this.svgHeight)
      .call(responsify);

    const defs = svg.append("svg:defs");

    // Subtle dot-matrix canvas background pattern synced with zoom/pan transforms
    const dotPattern = defs
      .append("pattern")
      .attr("id", "graph-dot-matrix")
      .attr("width", 24)
      .attr("height", 24)
      .attr("patternUnits", "userSpaceOnUse");
    dotPattern
      .append("circle")
      .attr("class", "canvas-dot")
      .attr("cx", 12)
      .attr("cy", 12)
      .attr("r", 1.15);
    this.selections.dotPattern = dotPattern;

    // Soft ambient node drop-shadow filter
    const shadowFilter = defs
      .append("filter")
      .attr("id", "graph-node-shadow")
      .attr("x", "-35%")
      .attr("y", "-35%")
      .attr("width", "170%")
      .attr("height", "170%");
    shadowFilter
      .append("feGaussianBlur")
      .attr("in", "SourceAlpha")
      .attr("stdDeviation", "3.2")
      .attr("result", "shadowBlur");
    shadowFilter
      .append("feOffset")
      .attr("in", "shadowBlur")
      .attr("dx", "0")
      .attr("dy", "2.5")
      .attr("result", "shadowOffset");
    shadowFilter
      .append("feColorMatrix")
      .attr("in", "shadowOffset")
      .attr("type", "matrix")
      .attr("values", "0 0 0 0 0.06  0 0 0 0 0.09  0 0 0 0 0.16  0 0 0 0.18 0")
      .attr("result", "shadowMatrix");
    const shadowMerge = shadowFilter.append("feMerge");
    shadowMerge.append("feMergeNode").attr("in", "shadowMatrix");
    shadowMerge.append("feMergeNode").attr("in", "SourceGraphic");

    // Amber warning glow filter for circular dependency feedback loops
    const amberGlowFilter = defs
      .append("filter")
      .attr("id", "graph-amber-glow")
      .attr("x", "-45%")
      .attr("y", "-45%")
      .attr("width", "190%")
      .attr("height", "190%");
    amberGlowFilter
      .append("feGaussianBlur")
      .attr("in", "SourceGraphic")
      .attr("stdDeviation", "3.2")
      .attr("result", "amberBlur");
    const amberMerge = amberGlowFilter.append("feMerge");
    amberMerge.append("feMergeNode").attr("in", "amberBlur");
    amberMerge.append("feMergeNode").attr("in", "SourceGraphic");

    // Glassmorphic role-coded node gradients
    const createNodeGradient = (id, prefix) => {
      const grad = defs
        .append("linearGradient")
        .attr("id", id)
        .attr("x1", "15%")
        .attr("y1", "10%")
        .attr("x2", "85%")
        .attr("y2", "90%");
      grad.append("stop").attr("offset", "0%").attr("class", `${prefix}-start`);
      grad.append("stop").attr("offset", "100%").attr("class", `${prefix}-end`);
    };
    createNodeGradient("nodeGradInput", "node-grad-input");
    createNodeGradient("nodeGradStock", "node-grad-stock");
    createNodeGradient("nodeGradOutput", "node-grad-output");
    createNodeGradient("nodeGradRole", "node-grad-role");
    createNodeGradient("nodeGradUnlinked", "node-grad-unlinked");
    createNodeGradient("nodeGradGroup", "node-grad-group");

    // Refined tapered dart arrowhead markers (themed via CSS variables, no inline fill)
    const createArrowMarker = (id, cssClass) => {
      defs
        .append("svg:marker")
        .attr("id", id)
        .attr("viewBox", "0 -4 9 8")
        .attr("refX", 7.5)
        .attr("refY", 0)
        .attr("markerUnits", "userSpaceOnUse")
        .attr("markerWidth", 9)
        .attr("markerHeight", 9)
        .attr("orient", "auto")
        .append("svg:path")
        .attr("class", `graph-marker-path ${cssClass}`)
        .attr("d", "M0,-3.2 L8.2,0 L0,3.2 L1.8,0 Z");
    };
    createArrowMarker("end", "marker-default");
    createArrowMarker("end-unused", "marker-unused");
    createArrowMarker("end-relaxed", "marker-relaxed");
    createArrowMarker("end-unused-relaxed", "marker-unused-relaxed");
    createArrowMarker("end-circularDependency", "marker-circular");
    createArrowMarker("end-highlight", "marker-highlight");

    // Dot-matrix background layer beneath the zoomable graph viewport
    svg
      .append("rect")
      .attr("class", "graph-canvas-bg")
      .attr("x", 0)
      .attr("y", 0)
      .attr("width", "100%")
      .attr("height", "100%")
      .attr("fill", "url(#graph-dot-matrix)");

    // Add zoom and panning triggers
    this.zoom = d3
      .zoom()
      .scaleExtent([0.25, 2.5])
      .wheelDelta(myDelta)
      .on("zoom", this.zoomed);
    svg.call(this.zoom);

    function myDelta(event) {
      return (-event.deltaY * (event.deltaMode ? 120 : 1)) / 1500;
    }

    const graph = svg.append("g").attr("class", "graph-viewport");
    this.selections.graph = graph;
    this.selections.linksLayer = graph.append("g").attr("class", "links-layer");
    this.selections.nodesLayer = graph.append("g").attr("class", "nodes-layer");
    this.selections.badgesLayer = graph.append("g").attr("class", "badges-layer");
    this.selections.labelsLayer = graph.append("g").attr("class", "labels-layer");

    await this.updateData();
    await this.handleSelectedNodeIdChange();
    this.findNodeGroupAndExpand(this.selectedNodeId);
  },

  beforeUpdate() {
    //console.log("beforeUpdate()");
  },
  updated() {
    //console.log("updated()");
  },
  beforeUnmount() {
    if (this.simulation) {
      this.simulation.stop();
    }
  },

  methods: {
    ...pickActions(useModelStore, [
      "addLink",
      "deleteLink",
      "relaxLink",
      "relaxLinkMore",
      "restoreLinkForce",
      "createNodeGroup",
      "addToNodeGroup",
      "removeNodeFromGroup",
      "disbandNodeGroup",
    ]),
    ...pickActions(useUiStore, ["setSelectedNodeId"]),

    filterFn(val, update, abort) {
      update(() => {
        if (val === "") {
          this.filteredNodeOptions = this.nodeOptions;
        } else {
          const needle = val.toLowerCase();
          this.filteredNodeOptions = this.nodeOptions.filter(
            (v) => v.label.toLowerCase().indexOf(needle) > -1
          );
        }
        this.filteredNodeOptions.sort((a, b) => {
          if (a.label.toLowerCase() < b.label.toLowerCase()) {
            return -1;
          }
          if (a.label.toLowerCase() > b.label.toLowerCase()) {
            return 1;
          }
          return 0;
        });
      });
    },
    abortFilterFn() {
      // console.log('delayed filter aborted')
    },
    searchNodeId(nodeId) {
      this.setSelectedNodeId(nodeId);
    },

    tick() {
      let that = this;
      // If no data is ready or graph element not ready, do nothing
      if (!this.d3Data || !this.selections.graph) {
        return;
      }
      //this.simulation.stop();

      let ramp = 1;
      if (this.isRampingForces) {
        if (this.iterationCount < this.rampDuration) {
          // Smooth progressive ramp from small initial fraction (0.05) up to 1.0
          const progress = this.iterationCount / this.rampDuration;
          // Smoothstep curve for seamless acceleration without jerks
          const smoothProgress = progress * progress * (3 - 2 * progress);
          ramp = 0.05 + 0.95 * smoothProgress;
        } else {
          this.isRampingForces = false;
          ramp = 1;
        }
      }

      this.simulation
        .force("collide")
        .strength(that.forceProperties.collide.strength * ramp)
        .radius(function (node) {
          if (node.toRemove) return 0;
          else return nodeRadius * 1.3; // * (1 - that.simulation.alpha());
        })
        .iterations(that.forceProperties.collide.iterations);

      this.simulation
        .force("charge")
        .strength(that.forceProperties.charge.strength * ramp);

      this.simulation
        .force("gravity")
        .strength(that.forceProperties.gravity.strength * ramp);

      this.simulation
        .force("link")
        .distance(function (link) {
          if (link.newlyEntered)
            return (
              that.forceProperties.link.distance *
              Math.min(1, Math.max(0.2, ramp))
            );
          else return that.forceProperties.link.distance;
        })
        .strength(function (link) {
          const baseStrength =
            that.forceProperties.link.strength * (link.strengthFactor || 1);
          return baseStrength * ramp;
        })
        .iterations(that.forceProperties.link.iterations);

      if (this.isRampingForces) {
        // High damping (0.35) during initial adjustment prevents high velocities,
        // relaxing smoothly to standard 0.1 at full ramp.
        const decay = 0.35 - 0.25 * ((ramp - 0.05) / 0.95);
        this.simulation.velocityDecay(decay);
      } else {
        this.simulation.velocityDecay(0.1);
      }

      const isPositioned = (d) =>
        d && d.x != null && !isNaN(d.x) && d.y != null && !isNaN(d.y);

      const transform = (d) => {
        if (isPositioned(d)) {
          return "translate(" + d.x + "," + d.y + ")";
        }
        return "translate(-9999,-9999)";
      };

      const badgeTransform = (d) => {
        if (isPositioned(d)) {
          return `translate(${d.x + 21},${d.y - 21})`;
        }
        return "translate(-9999,-9999)";
      };

      const link = (d) => {
        if (this.useModernGraph) {
          return computeCurvedLinkPath(d, nodeRadius, 6);
        }
        const linkEndPoints = getNodeLinkEndPoints(d, nodeRadius, 3);
        return (
          "M" +
          linkEndPoints.sx +
          "," +
          linkEndPoints.sy +
          " L" +
          linkEndPoints.tx +
          "," +
          linkEndPoints.ty
        );
      };

      const graph = this.selections.graph;
      const linksLayer = this.selections.linksLayer || graph;
      const nodesLayer = this.selections.nodesLayer || graph;
      const badgesLayer = this.selections.badgesLayer || graph;
      const labelsLayer = this.selections.labelsLayer || graph;

      linksLayer.selectAll("path.link").attr("d", link);
      nodesLayer
        .selectAll("circle")
        .attr("transform", transform)
        .style("opacity", (d) => (isPositioned(d) ? 1 : 0));
      badgesLayer
        .selectAll("g.node-role-badge")
        .attr("transform", badgeTransform)
        .style("opacity", (d) => (isPositioned(d) ? 1 : 0));

      labelsLayer
        .selectAll("g.node-label-group")
        .attr("transform", transform)
        .style("opacity", (d) => (isPositioned(d) ? 1 : 0));

      this.iterationCount++;
      if (this.selections.svg) {
        this.selections.svg.attr("data-tick-count", String(this.iterationCount));
      }
      //this.simulation.stop();
    },

    applyLabelOffsets() {
      if (!this.selections || !this.selections.graph) return;
      const labelsLayer = this.selections.labelsLayer || this.selections.graph;
      const offsets = this.labelOffsetsById || {};

      labelsLayer
        .selectAll("g.node-label-group")
        .attr("data-offset-y", (d) => String(offsets[d.id] || 0))
        .each(function (d) {
          const offY = offsets[d.id] || 0;
          const groupSel = d3.select(this);
          groupSel.select("g.node-label-content").attr("transform", `translate(0,${offY})`);
          const leader = groupSel.select("line.node-label-leader");
          if (Math.abs(offY) > 0.5) {
            leader
              .attr("x1", 0)
              .attr("y1", 0)
              .attr("x2", 0)
              .attr("y2", offY)
              .style("display", null)
              .style("opacity", 1);
          } else {
            leader
              .attr("x1", 0)
              .attr("y1", 0)
              .attr("x2", 0)
              .attr("y2", 0)
              .style("display", "none")
              .style("opacity", 0);
          }
        });
    },

    refreshLabelOverlaps() {
      this.isSimulationRunning = false;
      if (!this.d3Data || !this.selections || !this.selections.graph) return;
      this.labelOffsetsById = resolveLabelOverlaps(
        this.d3Data.nodes,
        this.labelMetricsById || {}
      );
      this.applyLabelOffsets();
      if (this.selections.svg) {
        this.selections.svg.attr(
          "data-settled",
          this.d3Data.nodes.length > 0 ? "true" : "false"
        );
      }
    },

    savePositions() {
      const graph = this.selections.graph;
      let circlePositions = [];
      let logged = false;
      graph.selectAll("circle").each(function () {
        const thisCircle = d3.select(this);
        let tempStr = thisCircle.attr("transform").replace("translate(", "");
        tempStr = tempStr.replace(")", "");
        let xy = tempStr.split(",");
        circlePositions.push({
          id: thisCircle.data()[0].id,
          x: xy[0],
          y: xy[1],
        });
      });
      this.simulation.on("end.savePositions", null); //remove savePositions function from simulation on end

      (async () => {
        while (
          !this.currentModel // define the condition as you like
        )
          await new Promise((resolve) => setTimeout(resolve, 200));

        let saveFile = {
          modelId: this.currentModel.id,
          expandedNodeGroups: this.expandedNodeGroups,
          circlePositions,
        };
        //if circlePositions are valid, then save
        if (circlePositions.length && !isNaN(circlePositions[0].x)) {
          //console.log("saving positions");
          //console.log("iterationCount", this.iterationCount);
          if (typeof window !== "undefined" && window.indexedDB) {
            idb.saveDependencyGraphDisplay(saveFile);
          }
        }
      })();
    },

    getVisibleData(payload) {
      let that = this;
      let collapsedNodeGroups, nodesInCollapsedGroup;

      let nodes = [...this.storeData.nodes];
      let links = [...this.storeData.links];

      // Hiding is display-only: The world model is hidden from the user's canvas by default,
      // and can be unhidden by the user. Hiding must NEVER be implemented as calculation exclusion —
      // the values flow into the user's numbers whether or not anyone looks.
      if (!this.showWorldFactors) {
        const hiddenIds = new Set(nodes.filter((n) => isWorldFactor(n)).map((n) => n.id));
        nodes = nodes.filter((n) => !hiddenIds.has(n.id));
        links = links.filter((l) => !hiddenIds.has(l.source) && !hiddenIds.has(l.target));
      }

      //update "isInCircularDependency" attribute
      nodes.forEach(function (node) {
        delete node.isInCircularDependency;
      });
      links.forEach(function (link) {
        delete link.isInCircularDependency;
      });
      if (that.circularNodeIds) {
        nodes.forEach(function (node) {
          if (that.circularNodeIds.includes(node.id))
            node.isInCircularDependency = true;
          else delete node.isInCircularDependency;
        });
        links.forEach(function (link) {
          if (
            that.circularNodeIds.includes(link.source) &&
            that.circularNodeIds.includes(link.target)
          )
            link.isInCircularDependency = true;
          else delete link.isInCircularDependency;
        });
      }

      //remove newlyEntered from d3Data nodes and inks
      this.d3Data.nodes.forEach((n) => (n.newlyEntered = false));
      this.d3Data.links.forEach((l) => (l.newlyEntered = false));

      //compute collapsedNodeGroups
      if (this.currentModel.nodeGroups && this.expandedNodeGroups)
        collapsedNodeGroups = this.currentModel.nodeGroups.filter(
          (group) => !that.expandedNodeGroups.includes(group.id)
        );
      else if (this.currentModel.nodeGroups)
        collapsedNodeGroups = [...this.currentModel.nodeGroups];
      else collapsedNodeGroups = [];

      let sortedNodeGroups = [];
      if (this.currentModel.nodeGroups && this.currentModel.nodeGroups.length)
        sortedNodeGroups = this.topoSortNodeGroups(
          this.currentModel.nodeGroups
        );

      //for collapsed node groups, replace individual nodes with a group node
      sortedNodeGroups.forEach(function (nodeGroup) {
        //find collapsedNodeGroup with matching id as the sorted group
        let collapsedGroup = collapsedNodeGroups.find(
          (group) => group.id == nodeGroup.id
        );
        if (collapsedGroup) {
          let d3Node,
            xSum = 0,
            ySum = 0,
            collapsedD3NodesInGroupCount = 0;
          let nodeForCollapsedGroup = {
            id: collapsedGroup.id,
            name: collapsedGroup.name,
            isNodeGroup: true,
            class: "group",
            isNew: false,
            isInCircularDependency: false,
            isSelfBlocking: false,
            symbolFormula: "exist",
          };
          //collect problems from nodes in group then remove the nodes
          nodesInCollapsedGroup = nodes.filter((node) =>
            collapsedGroup.nodeIds.includes(node.id)
          );
          nodesInCollapsedGroup.forEach(function (node) {
            if (node.isNew) nodeForCollapsedGroup.isNew = true;
            if (node.isInCircularDependency)
              nodeForCollapsedGroup.isInCircularDependency = true;
            if (node.isSelfBlocking)
              nodeForCollapsedGroup.isSelfBlocking = true;
            if (node.symbolFormula == "")
              nodeForCollapsedGroup.symbolFormula = "";

            // add node's x y positions to accumulator in preparation for
            // calculating average position
            if (that.d3Data.nodes.length) {
              d3Node = that.d3Data.nodes.find((n) => n.id == node.id);
              if (d3Node) {
                xSum += d3Node.x;
                ySum += d3Node.y;
                collapsedD3NodesInGroupCount++;
              }
            }
          });

          //remove nodes from collapsed node group
          nodes = nodes.filter(
            (node) => !collapsedGroup.nodeIds.includes(node.id)
          );

          //add group node; first initialize with average position of child nodes if available
          if (collapsedD3NodesInGroupCount) {
            nodeForCollapsedGroup.x = xSum / collapsedD3NodesInGroupCount;
            nodeForCollapsedGroup.y = ySum / collapsedD3NodesInGroupCount;
            nodeForCollapsedGroup.vx = 0;
            nodeForCollapsedGroup.vy = 0;
            nodeForCollapsedGroup.newlyEntered = true;
          }
          nodes.push(nodeForCollapsedGroup);

          //remove links with both ends in group
          links = links.filter(function (link) {
            return !(
              collapsedGroup.nodeIds.includes(link.source) &&
              collapsedGroup.nodeIds.includes(link.target)
            );
          });

          //redirect links w/ one end in group to group node
          //TODO: do not show "delete" in context menu for these links
          links.forEach(function (link, index, linksArray) {
            if (
              collapsedGroup.nodeIds.includes(link.source) &&
              !collapsedGroup.nodeIds.includes(link.target)
            ) {
              let newLink = Object.assign({}, link);
              newLink.source = collapsedGroup.id;
              links.splice(index, 1, newLink);
            }
            if (
              !collapsedGroup.nodeIds.includes(link.source) &&
              collapsedGroup.nodeIds.includes(link.target)
            ) {
              let newLink = Object.assign({}, link);
              newLink.target = collapsedGroup.id;
              links.splice(index, 1, newLink);
            }
          });
        }
      });
      //get nodes in newly expanded nodeGroup, use exiting group node position for new nodes
      if (payload && payload.newlyExpandedGroupId) {
        let newlyExpandedGroup = this.currentModel.nodeGroups.find(
          (g) => g.id == payload.newlyExpandedGroupId //
        );
        //console.log("newly expanded group", newlyExpandedGroup);
        //get exiting group node position
        let exitingGroupNode = that.d3Data.nodes.find(
          (n) => n.id == newlyExpandedGroup.id
        );
        //console.log("exiting groupNode", exitingGroupNode);
        if (newlyExpandedGroup && exitingGroupNode) {
          let nodeInGroupCount = 0;
          let totalNodesInGroup = newlyExpandedGroup.nodeIds.length;
          newlyExpandedGroup.nodeIds.forEach(function (nodeId) {
            let nodeInGroup = nodes.find((n) => n.id == nodeId);
            if (nodeInGroup) {
              // Symmetrically space entering nodes in a gentle radius around exiting group node
              let angle =
                totalNodesInGroup > 1
                  ? (2 * Math.PI * nodeInGroupCount) / totalNodesInGroup
                  : 0;
              let spreadRadius = Math.min(24, nodeRadius * 0.7);
              nodeInGroup.x =
                exitingGroupNode.x + spreadRadius * Math.cos(angle);
              nodeInGroup.y =
                exitingGroupNode.y + spreadRadius * Math.sin(angle);
              nodeInGroup.vx = 0;
              nodeInGroup.vy = 0;
              nodeInGroup.newlyEntered = true;
              nodeInGroupCount++;
            }
          });
        }
      }

      //if nothing in d3Data (meaning the simulation is new)
      //then set initial positions node.x, node.y
      if (that.d3Data.nodes.length == 0) {
        let circlePositions = that.initialCirclePositions;
        if (circlePositions && circlePositions.length)
          nodes.forEach(function (node) {
            let circlePosition = circlePositions.find((c) => c.id == node.id);
            if (circlePosition) {
              if (!isNaN(circlePosition.x)) node.x = Number(circlePosition.x);
              if (!isNaN(circlePosition.y)) node.y = Number(circlePosition.y);
            }
          });
      }

      //TODO: remove duplicate group-to-group links and add count

      return { nodes, links };
    },

    topoSortNodeGroups(storeNodeGroups) {
      let nodeGroups = JSON.parse(JSON.stringify(storeNodeGroups));
      //compute inDegrees of each node group
      nodeGroups.forEach((group) => {
        //how many times the group appears as the parent
        group.parentDegree = nodeGroups.filter(
          (x) => x.parentId == group.id
        ).length;
      });
      let L = []; //for storing sorted elements
      let S = nodeGroups.filter((group) => group.parentDegree == 0); //groups with no children
      let unvisitedGroups = nodeGroups.filter(
        (group) => group.parentDegree != 0
      );
      let g = null; //group to process
      let parent = null; //a working variable

      while (S.length) {
        // remove a group g from S and append to tail of L
        g = S.shift();
        L.push(g);
        if (g.parentId) {
          parent = unvisitedGroups.find((group) => group.id == g.parentId);
          if (parent) {
            parent.parentDegree--;
            if (parent.parentDegree == 0) {
              S.push(parent);
              //remove parent from unvisited groups
              for (var i = 0; i < unvisitedGroups.length; i++) {
                if (unvisitedGroups[i] === parent) {
                  unvisitedGroups.splice(i, 1);
                }
              }
            }
          }
        }
      }
      //now try to sort out unvisited groups (ones in or blocked by a cycle)

      try {
        //if there are unvisited groups, then graph has at least one cycle
        if (unvisitedGroups.length) {
          const groupNames = unvisitedGroups
            .map((group) => group.name)
            .join(", ");
          //console.log("unvisitedNodeGroups: ", groupNames);
          throw "Circular hierarchy detected in node groups: " + groupNames;
        }
      } catch (err) {
        //console.log(err);
        showErrorMessage("Error sorting node groups", err.message);
      }
      return L;
    },

    prepD3DataAndUpdate(payload) {
      if (this.nodes && this.currentModel) {
        /*continue*/
      } else return;
      var that = this;
      let visibleData = this.getVisibleData(payload);
      let visibleNodes = visibleData.nodes;
      let visibleLinks = visibleData.links;
      let modifyingExistingGraph = false;

      var dataChanged = false;
      var graphTextChange = false;
      //mark each node in d3Data.nodes as unconfirmed
      if (this.d3Data.nodes.length > 0) {
        this.d3Data.nodes.forEach(function (d3Node) {
          d3Node.unconfirmed = "true";
        });
        modifyingExistingGraph = true;
      }
      let matchedD3Node = null;
      //for each in visibleNodes, update in d3Data.nodes, add it, or remove it
      visibleNodes.forEach(function (visibleNode) {
        //if visibleNode exists in d3Data.nodes already
        if (
          //declaration inside if conditional intended
          (matchedD3Node = that.d3Data.nodes.filter(
            (d3Node) => d3Node.id == visibleNode.id
          )[0])
        ) {
          //remove "unconfirmed" flag
          delete matchedD3Node.unconfirmed;
          //update d3Data node with values from visibleNode
          if (matchedD3Node.name != visibleNode.name) {
            matchedD3Node.name = visibleNode.name;
            graphTextChange = true;
          }
          if (matchedD3Node.class != visibleNode.class) {
            matchedD3Node.class = visibleNode.class;
            dataChanged = true;
          }
          if (matchedD3Node.isSelfBlocking != visibleNode.isSelfBlocking) {
            matchedD3Node.isSelfBlocking = visibleNode.isSelfBlocking;
            graphTextChange = true;
          }
          if (matchedD3Node.isNew != visibleNode.isNew) {
            matchedD3Node.isNew = visibleNode.isNew;
            graphTextChange = true;
          }
          if (
            matchedD3Node.isInCircularDependency !=
            visibleNode.isInCircularDependency
          ) {
            matchedD3Node.isInCircularDependency =
              visibleNode.isInCircularDependency;
            graphTextChange = true;
            dataChanged = true;
          }
          if (matchedD3Node.symbolFormula != visibleNode.symbolFormula) {
            matchedD3Node.symbolFormula = visibleNode.symbolFormula;
            graphTextChange = true;
          }
        } else {
          that.d3Data.nodes.push(Object.assign({}, visibleNode));
          dataChanged = true;
        }
      });
      //remove unconfirmed nodes in data.nodes
      if (that.d3Data.nodes.length > 0) {
        var originalNodeCount = that.d3Data.nodes.length;
        that.d3Data.nodes = that.d3Data.nodes.filter(function (node) {
          return typeof node.unconfirmed === "undefined"; //node does not have 'unconfirmed' property
        });
        if (that.d3Data.nodes.length != originalNodeCount) {
          dataChanged = true;
        }
      }

      //now do the links
      //console.log("finished handling nodes; starting on links");
      //mark each link in data.links as unconfirmed
      if (this.d3Data.links.length > 0) {
        this.d3Data.links.forEach(function (d3Link) {
          d3Link.unconfirmed = "true";
        });
      }
      let matchedD3Link = null;

      //for each in visibleLinks,
      visibleLinks.forEach(function (visibleLink) {
        if (
          //if a match in d3Data.links is found
          (matchedD3Link = that.d3Data.links.filter(
            (d3Link) =>
              d3Link.source.id == visibleLink.source &&
              d3Link.target.id == visibleLink.target &&
              d3Link.hasReciprocal == visibleLink.hasReciprocal &&
              d3Link.isBlocking == visibleLink.isBlocking &&
              d3Link.isUnused == visibleLink.isUnused &&
              d3Link.isInCircularDependency ==
                visibleLink.isInCircularDependency &&
              d3Link.strengthFactor == visibleLink.strengthFactor
          )[0])
        ) {
          //then remove "unconfirmed" mark
          delete matchedD3Link.unconfirmed;
        } //else visibleLink does not exist in data; clone it there
        else {
          if (modifyingExistingGraph) visibleLink.newlyEntered = true;
          that.d3Data.links.push(Object.assign({}, visibleLink));
          dataChanged = true;
        }
      });
      //remove unconfirmed links in data.links
      if (that.d3Data.links.length > 0) {
        var originalLinkCount = that.d3Data.links.length;
        that.d3Data.links = that.d3Data.links.filter(function (link) {
          //only keep links that do not have 'unconfirmed' property
          return typeof link.unconfirmed === "undefined";
        });
        if (that.d3Data.links.length != originalLinkCount) {
          dataChanged = true;
        }
      }
      if (dataChanged) {
        //To draw relaxed links first (so they do not cover other links),
        //sort links so relaxed links come first.
        that.d3Data.links.sort((a, b) => a.strengthFactor - b.strengthFactor);
        //draw links in circular dependency last
        that.d3Data.links.sort((a, b) =>
          a.isInCircularDependency && !b.isInCircularDependency
            ? 1
            : !a.isInCircularDependency && b.isInCircularDependency
            ? -1
            : 0
        );
        this.updateData({
          modifyingExistingGraph,
          isGroupToggle: Boolean(
            payload &&
              (payload.isGroupToggle ||
                payload.newlyExpandedGroupId ||
                payload.newlyCollapsedGroupId)
          ),
        });
      }
      if (graphTextChange && !dataChanged) {
        this.updateNodeClassAndText(true, 0.001);
      }
    },
    updateData(options) {
      let restartForceSimulation =
        options && options.hasOwnProperty("restartForceSimulation")
          ? options.restartForceSimulation
          : true;
      let modifyingExistingGraph =
        options && options.hasOwnProperty("modifyingExistingGraph")
          ? options.modifyingExistingGraph
          : false;
      let isGroupToggle =
        options && options.hasOwnProperty("isGroupToggle")
          ? options.isGroupToggle
          : false;
      var that = this;

      if (isGroupToggle) {
        this.isRampingForces = true;
        this.iterationCount = 0;
      }

      // stop the previous simulation
      if (restartForceSimulation && this.simulation) this.simulation.stop();
      if (!this.d3Data || !this.simulation || !this.selections.graph) return;
      this.simulation.nodes(this.d3Data.nodes);
      this.simulation.force("link").links(this.d3Data.links);

      //const simulation = this.simulation;
      const graph = this.selections.graph;
      const svg = this.selections.svg;
      const linksLayer = this.selections.linksLayer || graph;
      const nodesLayer = this.selections.nodesLayer || graph;

      const markerForLink = (d) => {
        if (d.isInCircularDependency) return "url(#end-circularDependency)";
        if (d.isUnused && d.strengthFactor < 1) return "url(#end-unused-relaxed)";
        if (d.strengthFactor < 1) return "url(#end-relaxed)";
        if (d.isUnused) return "url(#end-unused)";
        return "url(#end)";
      };

      const attachLinkContextMenu = (selection) => {
        selection.on("contextmenu", function (event, d) {
          event.preventDefault();
          function composeLinkContextMenuItems(linkDatum) {
            let linkIsRelaxed = linkDatum.strengthFactor < 1;
            const baseLinkContextMenuItems = [
              {
                label: that.$t("Remove this link"),
                handler: function () {
                  //"this" is the parameter of handler.call(parameter); a link in this case
                  that.deleteLink({
                    link: {
                      influencerNodeId: this.source.id,
                      influenceeNodeId: this.target.id,
                    },
                    modelId: that.$route.params.modelId,
                  });
                },
              },
            ];
            const unrelaxedLinkContextMenuItems = [
              {
                label: that.$t("Loosen this link (layout only)"),
                handler: function () {
                  //"this" is the parameter of handler.call(parameter); a link in this case
                  that.relaxLink({
                    link: {
                      influencerNodeId: this.source.id,
                      influenceeNodeId: this.target.id,
                    },
                    modelId: that.$route.params.modelId,
                  });
                },
              },
            ];
            const relaxedLinkContextMenuItems = [
              {
                label: that.$t("Loosen more"),
                handler: function () {
                  //"this" is the parameter of handler.call(parameter); a link in this case
                  that.relaxLinkMore({
                    link: {
                      influencerNodeId: this.source.id,
                      influenceeNodeId: this.target.id,
                    },
                    modelId: that.$route.params.modelId,
                  });
                },
              },
              {
                label: that.$t("Tighten again"),
                handler: function () {
                  //"this" is the parameter of handler.call(parameter); a link in this case
                  that.restoreLinkForce({
                    link: {
                      influencerNodeId: this.source.id,
                      influenceeNodeId: this.target.id,
                    },
                    modelId: that.$route.params.modelId,
                  });
                },
              },
            ];
            if (that.readOnly) {
              return [];
            }

            let items = [];
            //TODO: distinguish between links to nodes and to node groups
            items.push(...baseLinkContextMenuItems);
            if (linkIsRelaxed) items.push(...relaxedLinkContextMenuItems);
            else items.push(...unrelaxedLinkContextMenuItems);
            return items;
          }
          let linkContextMenuItems = composeLinkContextMenuItems(d);
          let linkContextMenu = that
            .contextMenu()
            .items(...linkContextMenuItems);
          linkContextMenu(
            d3.pointer(event, svg.node())[0],
            d3.pointer(event, svg.node())[1],
            d
          );
        });
      };

      const linkSelection = linksLayer
        .selectAll("path.link")
        .data(this.d3Data.links)
        .join("path")
        .attr(
          "class",
          (d) =>
            "link " +
            (d.isBlocking ? "" : "nonBlocking ") +
            (d.isUnused ? "unused " : "") +
            (d.isInCircularDependency ? "inCircularDependency " : "") +
            (d.strengthFactor < 1 ? "relaxed " : "")
        )
        .attr("marker-end", markerForLink);

      attachLinkContextMenu(linkSelection);

      // Nodes should always be redrawn to avoid lines above them
      nodesLayer.selectAll("circle").remove();

      nodesLayer
        .selectAll("circle")
        .data(this.d3Data.nodes)
        .enter()
        .append("circle")
        .attr("data-node-id", (d) => d.id)
        .attr("transform", (d) =>
          d.x != null && !isNaN(d.x) && d.y != null && !isNaN(d.y)
            ? `translate(${d.x},${d.y})`
            : "translate(-9999,-9999)"
        )
        .style("opacity", (d) =>
          d.x != null && !isNaN(d.x) && d.y != null && !isNaN(d.y) ? 1 : 0
        )
        .each(function (node) {
          if (node.newlyEntered) {
            d3.select(this).transition().attr("r", nodeRadius);
          } else {
            d3.select(this).attr("r", nodeRadius);
          }
        })
        .call(
          d3
            .drag()
            .on("start", this.nodeDragStarted)
            .on("drag", this.nodeDragged)
            .on("end", this.nodeDragEnded)
        )
        .on("mouseover", this.nodeMouseOver)
        .on("mouseout", this.nodeMouseOut)
        .on("contextmenu", function (event, d) {
          event.preventDefault();
          that.nodeClick(event, d, "contextMenuClick");

          function composeNodeContextMenuItems() {
            //add additional items to menu if applicable
            //if node is not in a group, then show corresponding options
            //loop through nodeGroups to find selectedNodeId

            let nodeIsInGroup = false;
            let nodeIsGroupNode = false;
            //console.log("selectedNodeId", that.selectedNodeId);
            if (that.currentModel.nodeGroups)
              that.currentModel.nodeGroups.forEach(function (nodeGroup) {
                if (nodeGroup.nodeIds.includes(that.selectedNodeId)) {
                  //console.log("nodeIsInGroup");
                  nodeIsInGroup = true;
                }
                if (nodeGroup.id == that.selectedNodeId) {
                  nodeIsGroupNode = true;
                }
              });

            let someNodeGroupIsSelected = that.selectedNodeGroup ? true : false;
            let selectedNodeIsInSelectedGroup = false;
            if (
              that.selectedNodeGroup &&
              that.selectedNodeId &&
              that.selectedNodeGroup.nodeIds.includes(that.selectedNodeId)
            )
              selectedNodeIsInSelectedGroup = true;

            const baseNodeContextMenuItems = [
              {
                label: that.$t("Add a factor this one uses"),
                handler: function () {
                  that.showAddNode = true;
                  that.addNodeProps.sourceNodeId = that.selectedNodeId;
                  that.addNodeProps.newNodeRole = "influencer";
                },
              },
              {
                label: that.$t("Add a factor that uses this one"),
                handler: function () {
                  that.showAddNode = true;
                  that.addNodeProps.sourceNodeId = that.selectedNodeId;
                  that.addNodeProps.newNodeRole = "influencee";
                },
              },
              {
                label: that.$t("Link to a factor this one uses"),
                handler: function () {
                  that.showAddLink = true;
                  that.linkToSubmit.sourceNodeId = that.selectedNodeId;
                  that.linkToSubmit.targetNodeId = "";
                  that.linkToSubmit.targetType = "influencer";
                },
              },
              {
                label: that.$t("Link to a factor that uses this one"),
                handler: function () {
                  that.showAddLink = true;
                  that.linkToSubmit.sourceNodeId = that.selectedNodeId;
                  that.linkToSubmit.targetNodeId = "";
                  that.linkToSubmit.targetType = "influencee";
                },
              },

              {
                label: that.$t("Delete factor"),
                handler: function () {
                  that.showDeleteNode = true;
                },
              },
            ];

            const notInNodeGroupContextMenuItems = [
              {
                label: that.$t("Start a group"),
                handler: async function () {
                  let node = that.storeData.nodes.find(
                    (n) => n.id == that.selectedNodeId
                  );
                  let nodeGroup = await that.createNodeGroup({
                    nodeId: that.selectedNodeId,
                    groupName: node.name,
                  });
                  useUiStore(that.$pinia).setSelectedNodeGroupId(nodeGroup.id);
                  //TODO: set nodeGroup as expanded
                  let expandedNodeGroups = [...that.expandedNodeGroups];
                  expandedNodeGroups.push(nodeGroup.id);
                  that.expandedNodeGroups = expandedNodeGroups;
                },
              },
            ];

            const addToSelectedNodeGroupMenuItems = [
              {
                label: that.$t("Add to the selected group"),
                handler: async function () {
                  await that.addToNodeGroup({
                    nodeId: that.selectedNodeId,
                    nodeIsGroupNode: nodeIsGroupNode,
                    nodeGroupId: that.selectedNodeGroup.id,
                  });
                },
              },
            ];

            const selectedNodeIsGroupNodeMenuItems = [
              {
                label: that.$t("Show the group's factors"),
                handler: async function () {
                  that.expandGroup(that.selectedNodeId);
                },
              },
            ];

            const selectedInNodeGroupMenuItems = [
              {
                label: that.$t("Remove from group"),
                handler: async function () {
                  await that.removeNodeFromGroup({
                    nodeId: that.selectedNodeId,
                    nodeIsGroupNode: nodeIsGroupNode,
                    nodeGroupId: that.selectedNodeGroup.id,
                  });
                },
              },
              {
                label: that.$t("Collapse group"),
                handler: async function () {
                  let expandedNodeGroups = [...that.expandedNodeGroups];
                  const index = that.expandedNodeGroups.indexOf(
                    that.selectedNodeGroup.id
                  );
                  if (index > -1) {
                    expandedNodeGroups.splice(index, 1);
                    that.expandedNodeGroups = expandedNodeGroups;
                  }
                },
              },
              {
                label: that.$t("Ungroup"),
                handler: async function () {
                  that.$q
                    .dialog({
                      title: that.$t("confirmDisbandGroup"),
                      message: that.$t("confirmDisbandGroupMessage"),
                      cancel: true,
                      persistent: true,
                    })
                    .onOk(() => {
                      that.disbandNodeGroup(that.selectedNodeGroup.id);
                    });
                },
              },
            ];

            if (that.readOnly) {
              return [];
            }

            let items = [];
            if (!nodeIsGroupNode) items.push(...baseNodeContextMenuItems);
            if (!nodeIsInGroup) items.push(...notInNodeGroupContextMenuItems);
            //TODO: modify condition below to exclude if selected group node is selected group
            if (
              !nodeIsInGroup &&
              someNodeGroupIsSelected &&
              that.selectedNodeGroup.id != that.selectedNodeId
            )
              items.push(...addToSelectedNodeGroupMenuItems);
            if (selectedNodeIsInSelectedGroup)
              items.push(...selectedInNodeGroupMenuItems);
            if (nodeIsGroupNode)
              items.push(...selectedNodeIsGroupNodeMenuItems);
            return items;
          }

          let nodeContextMenuItems = composeNodeContextMenuItems();
          let nodeContextMenu = that
            .contextMenu()
            .items(...nodeContextMenuItems);
          nodeContextMenu(
            d3.pointer(event, svg.node())[0],
            d3.pointer(event, svg.node())[1],
            d
          );
        })
        //.on("click", this.nodeClick);
        .on("click", function (event, d) {
          that.nodeClick(event, d, "regularClick");
        });
      this.updateNodeClassAndText(false, undefined, {
        deferOverlapResolution: restartForceSimulation,
      });

      if (restartForceSimulation) {
        this.simulation.on("end.savePositions", this.savePositions);
        this.iterationCount = 0;
        if (this.selections.svg) {
          this.selections.svg.attr("data-settled", "false");
        }
        const alphaToUse = isGroupToggle ? 0.6 : 1;
        this.simulation.alpha(alphaToUse).restart();
      }
    },
    updateNodeClassAndText(restartSimulation, alpha, options = {}) {
      const graph = this.selections.graph;
      const nodesLayer = this.selections.nodesLayer || graph;
      const badgesLayer = this.selections.badgesLayer || graph;
      const labelsLayer = this.selections.labelsLayer || graph;
      const roleNodesMap = this.roleNodesMap;

      const selectedIds = new Set(
        nodesLayer
          .selectAll("circle.selected")
          .data()
          .map((d) => d && d.id)
          .filter(Boolean)
      );
      const nodeIdsInNodeGroup = this.selectedNodeGroup
        ? this.selectedNodeGroup.nodeIds
        : [];
      const isPositioned = (d) =>
        d && d.x != null && !isNaN(d.x) && d.y != null && !isNaN(d.y);

      nodesLayer
        .selectAll("circle")
        .data(this.d3Data.nodes)
        .attr("data-node-id", (d) => d.id)
        .attr("data-role", (d) => resolveNodeRole(d, roleNodesMap).key)
        .attr("class", (d) => {
          const roleMeta = resolveNodeRole(d, roleNodesMap);
          return (
            "factor-node " +
            roleMeta.cssClass +
            " " +
            (d.class || "").concat(
              d.isSelfBlocking ? " selfBlocking" : "",
              d.isNew ? " new" : "",
              d.isInCircularDependency ? " inCircularDependency" : "",
              d.symbolFormula ? "" : " noFormula",
              nodeIdsInNodeGroup.includes(d.id) ? " nodeGroupSelected" : "",
              d.isNodeGroup &&
                this.selectedNodeGroup &&
                d.id == this.selectedNodeGroup.id
                ? " nodeGroupSelected"
                : "",
              selectedIds.has(d.id) || d.id == this.selectedNodeId
                ? " selected"
                : ""
            )
          );
        });

      // Role-coded micro-badges on the upper-right perimeter of each factor node
      badgesLayer.selectAll("g.node-role-badge").remove();
      const that = this;
      const badgeGroups = badgesLayer
        .selectAll("g.node-role-badge")
        .data(this.d3Data.nodes)
        .enter()
        .append("g")
        .attr("class", (d) => {
          const roleMeta = resolveNodeRole(d, roleNodesMap);
          return (
            `node-role-badge ${roleMeta.cssClass}` +
            (d.isInCircularDependency ? " inCircularDependency" : "")
          );
        })
        .attr("data-role", (d) => resolveNodeRole(d, roleNodesMap).key)
        .attr("aria-label", (d) =>
          that.$t(resolveNodeRole(d, roleNodesMap).labelKey)
        )
        .attr("transform", (d) =>
          isPositioned(d)
            ? `translate(${d.x + 21},${d.y - 21})`
            : "translate(-9999,-9999)"
        )
        .style("opacity", (d) => (isPositioned(d) ? 1 : 0));

      badgeGroups
        .append("rect")
        .attr("class", "role-badge-pill")
        .attr("x", -8)
        .attr("y", -8)
        .attr("width", 16)
        .attr("height", 16)
        .attr("rx", 8)
        .attr("ry", 8);

      badgeGroups
        .append("path")
        .attr("class", "role-badge-icon")
        .attr("d", (d) => resolveNodeRole(d, roleNodesMap).iconPath);

      badgeGroups
        .append("title")
        .text((d) => that.$t(resolveNodeRole(d, roleNodesMap).labelKey));

      // Precompute readable wrapped label metrics & overlap separation offsets
      const labelMetricsById = {};
      this.d3Data.nodes.forEach((d) => {
        if (!d || d.id == null) return;
        const displayText = buildNodeDisplayLabel(d);
        labelMetricsById[d.id] = wrapLabelLines(displayText, 88, 3);
      });
      this.labelMetricsById = labelMetricsById;
      const willRestart = Boolean(
        restartSimulation && alpha > this.simulation.alpha()
      );
      const deferOverlapResolution =
        options && options.deferOverlapResolution !== undefined
          ? Boolean(options.deferOverlapResolution)
          : Boolean(this.isSimulationRunning || willRestart);
      this.labelOffsetsById = deferOverlapResolution
        ? {}
        : resolveLabelOverlaps(this.d3Data.nodes, labelMetricsById);

      labelsLayer.selectAll("g.node-label-group, rect.node-label-pill, text").remove();

      const labelGroups = labelsLayer
        .selectAll("g.node-label-group")
        .data(this.d3Data.nodes)
        .enter()
        .append("g")
        .attr("class", (d) => {
          const roleMeta = resolveNodeRole(d, roleNodesMap);
          return (
            `node-label-group ${roleMeta.cssClass}` +
            (d.isInCircularDependency ? " inCircularDependency" : "")
          );
        })
        .attr("data-node-id", (d) => d.id)
        .attr("data-offset-y", (d) => String(this.labelOffsetsById[d.id] || 0))
        .attr("transform", (d) =>
          isPositioned(d)
            ? `translate(${d.x},${d.y})`
            : "translate(-9999,-9999)"
        )
        .style("opacity", (d) => (isPositioned(d) ? 1 : 0));

      labelGroups
        .append("line")
        .attr("class", "node-label-leader")
        .attr("x1", 0)
        .attr("y1", 0)
        .attr("x2", 0)
        .attr("y2", 0)
        .style("display", "none")
        .style("opacity", 0);

      const labelContent = labelGroups
        .append("g")
        .attr("class", "node-label-content")
        .attr("transform", (d) => `translate(0,${this.labelOffsetsById[d.id] || 0})`);

      labelContent
        .append("rect")
        .attr("class", (d) => {
          const roleMeta = resolveNodeRole(d, roleNodesMap);
          return (
            `node-label-pill ${roleMeta.cssClass}` +
            (d.isInCircularDependency ? " inCircularDependency" : "")
          );
        })
        .attr("data-node-id", (d) => d.id)
        .attr("x", (d) => -(labelMetricsById[d.id]?.pillWidth || 64) / 2)
        .attr("y", (d) => -(labelMetricsById[d.id]?.pillHeight || 22) / 2)
        .attr("width", (d) => labelMetricsById[d.id]?.pillWidth || 64)
        .attr("height", (d) => labelMetricsById[d.id]?.pillHeight || 22)
        .attr("rx", 6)
        .attr("ry", 6);

      const textSelection = labelContent
        .append("text")
        .attr("class", (d) => {
          const roleMeta = resolveNodeRole(d, roleNodesMap);
          return (
            `node-label ${roleMeta.cssClass}` +
            (d.isInCircularDependency ? " inCircularDependency" : "")
          );
        })
        .attr("data-node-id", (d) => d.id)
        .attr("x", 0)
        .attr("y", 0)
        .attr("text-anchor", "middle")
        .attr("dominant-baseline", "central");

      textSelection.each(function (d) {
        const textEl = d3.select(this);
        const metric =
          labelMetricsById[d.id] || wrapLabelLines(buildNodeDisplayLabel(d), 88, 3);
        const lines = metric.lines;
        const lineOffsets =
          metric.lineOffsets ||
          computeLabelLineOffsets(
            lines.length,
            metric.lineHeight || LABEL_LINE_HEIGHT_PX
          );
        lines.forEach((line, idx) => {
          textEl
            .append("tspan")
            .attr("x", 0)
            .attr("y", lineOffsets[idx])
            .attr("dominant-baseline", "central")
            .text(line);
        });
      });

      this.applyLabelOffsets();

      if (willRestart) {
        if (this.selections.svg) {
          this.selections.svg.attr("data-settled", "false");
        }
        this.simulation.alpha(alpha).restart();
      } else if (!deferOverlapResolution) {
        if (this.selections.svg) {
          this.selections.svg.attr(
            "data-settled",
            this.d3Data.nodes.length > 0 ? "true" : "false"
          );
        }
      }
    },
    updateForces() {
      const { simulation, forceProperties } = this;
      this.isRampingForces = false;
      if (simulation) {
        simulation.velocityDecay(0.1);
      }
      simulation
        .force("gravity")
        .strength(forceProperties.gravity.strength)
        .distanceMin(forceProperties.gravity.distanceMin)
        .distanceMax(forceProperties.gravity.distanceMax);
      simulation
        .force("charge")
        .strength(forceProperties.charge.strength)
        .distanceMin(forceProperties.charge.distanceMin)
        .distanceMax(forceProperties.charge.distanceMax);
      /*simulation
        .force("collide")
        .strength(forceProperties.collide.strength)
        //.radius(forceProperties.collide.radius)
        .iterations(forceProperties.collide.iterations);*/
      simulation
        .force("forceX")
        .x(forceProperties.forceX.x)
        .strength(function (d) {
          if (d.class == "unlinked") {
            return forceProperties.forceX.strength;
          } else {
            return 0;
          }
        });
      simulation
        .force("forceY")
        .y(forceProperties.forceY.y)
        .strength((d) => {
          if (d.class == "unlinked") {
            return forceProperties.forceX.strength;
            //return 0;
          } else {
            return 0;
          }
        });
      simulation
        .force("link")
        .distance(forceProperties.link.distance)
        .strength((d) => {
          return forceProperties.link.strength * d.strengthFactor;
        })
        .iterations(forceProperties.link.iterations);

      // updates ignored until this is run
      // restarts the simulation (important if simulation has already slowed down)
      this.labelOffsetsById = {};
      this.applyLabelOffsets();
      if (this.selections && this.selections.svg) {
        this.selections.svg.attr("data-settled", "false");
      }
      simulation.alpha(1).restart();
    },
    zoomed(event, d) {
      const transform = event.transform;
      this.selections.graph.attr("transform", transform);
      if (this.selections.dotPattern) {
        this.selections.dotPattern.attr("patternTransform", transform);
      }
    },
    zoomIn() {
      if (!this.zoom) return;
      const svgSel = this.selections.svg || d3.select("#dependencyGraph");
      svgSel
        .transition()
        .duration(280)
        .ease(d3.easeCubicOut)
        .call(this.zoom.scaleBy, 1.3);
    },
    zoomOut() {
      if (!this.zoom) return;
      const svgSel = this.selections.svg || d3.select("#dependencyGraph");
      svgSel
        .transition()
        .duration(280)
        .ease(d3.easeCubicOut)
        .call(this.zoom.scaleBy, 0.72);
    },
    resetZoom() {
      if (!this.zoom) return;
      const svgSel = this.selections.svg || d3.select("#dependencyGraph");
      svgSel
        .transition()
        .duration(360)
        .ease(d3.easeCubicOut)
        .call(this.zoom.transform, d3.zoomIdentity);
    },
    toggleShowWorldFactors() {
      this.showWorldFactors = !this.showWorldFactors;
      this.prepD3DataAndUpdate();
    },
    nodeDragStarted(event, d) {
      if (!event.active) {
        dragStartTime = new Date();
        this.labelOffsetsById = {};
        this.applyLabelOffsets();
        if (this.selections && this.selections.svg) {
          this.selections.svg.attr("data-settled", "false");
        }
        this.simulation.alphaTarget(0.3).restart();
      }
      d.fx = d.x;
      d.fy = d.y;
    },
    nodeDragged(event, d) {
      d.fx = event.x;
      d.fy = event.y;
      this.simulation.alphaTarget(0.3).restart();
    },
    nodeDragEnded(event, d) {
      if (!event.active) {
        //if dragged for more than 300ms, then save the final position
        dragEndTime = new Date();
        if (dragEndTime - dragStartTime > 300)
          this.simulation.on("end.savePositions", this.savePositions);
        this.simulation.alphaTarget(0);
      }
      d.fx = null;
      d.fy = null;
    },
    nodeMouseOver(event, d) {
      const graph = this.selections.graph;
      const nodesLayer = this.selections.nodesLayer || graph;
      const linksLayer = this.selections.linksLayer || graph;
      const badgesLayer = this.selections.badgesLayer || graph;
      const labelsLayer = this.selections.labelsLayer || graph;

      const circles = nodesLayer.selectAll("circle");
      const paths = linksLayer.selectAll("path.link");
      const badges = badgesLayer.selectAll("g.node-role-badge");
      const labelGroups = labelsLayer.selectAll("g.node-label-group");

      const related = [];
      related.push(d);
      this.simulation
        .force("link")
        .links()
        .forEach((link) => {
          if (link.source === d || link.target === d) {
            if (related.indexOf(link.source) === -1) {
              related.push(link.source);
            }
            if (related.indexOf(link.target) === -1) {
              related.push(link.target);
            }
          }
        });
      circles.classed("faded", true);
      circles
        .filter((df) => related.indexOf(df) > -1)
        .classed("faded", false)
        .classed("highlight", true);
      badges.classed("faded", true);
      badges
        .filter((df) => related.indexOf(df) > -1)
        .classed("faded", false)
        .classed("highlight", true);
      paths.classed("faded", true);
      paths
        .filter((df) => df.source === d || df.target === d)
        .classed("faded", false)
        .classed("highlight", true);
      labelGroups.classed("faded", true);
      labelGroups
        .filter((df) => related.indexOf(df) > -1)
        .classed("faded", false)
        .classed("highlight", true);
    },
    nodeMouseOut(event, d) {
      const graph = this.selections.graph;
      const nodesLayer = this.selections.nodesLayer || graph;
      const linksLayer = this.selections.linksLayer || graph;
      const badgesLayer = this.selections.badgesLayer || graph;
      const labelsLayer = this.selections.labelsLayer || graph;

      const circles = nodesLayer.selectAll("circle");
      const paths = linksLayer.selectAll("path.link");
      const badges = badgesLayer.selectAll("g.node-role-badge");
      const labelGroups = labelsLayer.selectAll("g.node-label-group");

      circles.classed("faded", false).classed("highlight", false);
      badges.classed("faded", false).classed("highlight", false);
      paths.classed("faded", false).classed("highlight", false);
      labelGroups.classed("faded", false).classed("highlight", false);
    },
    nodeClick(event, d, clickType) {
      //console.log("nodeClick", clickType);
      this.lastClickType = clickType;
      const circles = this.selections.graph.selectAll("circle");

      circles.classed("selected", false);
      circles.filter((td) => td === d).classed("selected", true);

      if (this.uiNodeChanged) {
        this.$q
          .dialog({
            title: "Unsaved changes",
            message:
              "<p>Changed: " +
              this.uiNodeChangedFields.join(", ") +
              "<p/><p>The changes you made will be lost. Really switch to another node?</p>",
            cancel: true,
            persistent: true,
            html: true,
          })

          .onOk(() => {
            this.setSelectedNodeId(d.id);
            circles.classed("selected", false);
            circles.filter((td) => td === d).classed("selected", true);
          });
      } else {
        this.setSelectedNodeId(d.id);
        circles.classed("selected", false);
        circles.filter((td) => td === d).classed("selected", true);
      }
      if (clickType == "regularClick") {
        const that = this;
        //look for node in model.nodeGroups
        if (this.currentModel.hasOwnProperty("nodeGroups")) {
          let selectedNodeGroupFound = false;
          this.currentModel.nodeGroups.forEach(function (nodeGroup) {
            if (
              (nodeGroup.hasOwnProperty("nodeIds") &&
                nodeGroup.nodeIds.includes(d.id)) ||
              nodeGroup.id == d.id
            ) {
              useUiStore(that.$pinia).setSelectedNodeGroupId(nodeGroup.id);
              selectedNodeGroupFound = true;
            }
          });
          if (!selectedNodeGroupFound) {
            useUiStore(that.$pinia).setSelectedNodeGroupId(null);
          }
        } else {
          useUiStore(that.$pinia).setSelectedNodeGroupId(null);
        }
        this.updateNodeClassAndText(false);
      }
    },
    contextMenu(hostD) {
      let svg = this.selections.svg;
      var height,
        that = this,
        width,
        margin = 0.1, // fraction of width
        items = [],
        rescale = false;

      function menu(x, y, hostD) {
        d3.select(".context-menu").remove();
        scaleItems();

        // Draw the menu
        //d3.select("svg")
        svg
          .append("g")
          .attr("class", "context-menu")
          .selectAll("tmp")
          .data(items)
          .enter()
          .append("g")
          .attr("class", "menu-entry")
          .style("cursor", "pointer")
          .on("mouseover", function () {
            d3.select(this).select("rect").style("fill", "rgb(200,200,200)");
          })
          .on("mouseout", function () {
            d3.select(this)
              .select("rect")
              .style("fill", "rgb(244,244,244)")
              .style("stroke", "white")
              .style("stroke-width", "1px");
          });

        let rects = d3.selectAll(".menu-entry").append("rect");
        rects
          .attr("class", "context-menu-rect")
          .attr("rx", 6)
          .attr("ry", 6)
          .attr("x", x)
          .attr("y", function (event, d) {
            const e = rects.nodes();
            const i = e.indexOf(this);
            return y + i * height;
          })
          .attr("width", width)
          .attr("height", height)
          .on("click", function (event, d) {
            d.handler.call(hostD);
          });

        let texts = d3.selectAll(".menu-entry").append("text");
        texts
          .attr("class", "context-menu-text")
          .text(function (d) {
            return d.label;
          })
          .attr("x", x)
          .attr("y", function (event, d) {
            const e = texts.nodes();
            const i = e.indexOf(this);
            return y + i * height;
          })
          .attr("dy", height - margin / 2)
          .attr("dx", margin);

        // Other interactions
        d3.select("body").on("click", function () {
          d3.select(".context-menu").remove();
        });
      }

      menu.items = function (e) {
        if (!arguments.length) return items;
        for (var i in arguments) items.push(arguments[i]);
        rescale = true;
        return menu;
      };

      // Automatically set width, height, and margin;
      function scaleItems() {
        if (rescale) {
          //d3.select("svg")
          svg
            .selectAll("tmp")
            .data(items)
            .enter()
            .append("text")
            .text(function (d) {
              return d.label;
            })
            .style("fill", "steelblue")
            .style("font-size", "15")
            .attr("x", -1000)
            .attr("y", -1000)
            .attr("class", "tmp");
          var z = d3
            .selectAll(".tmp")
            .nodes()
            .map(function (x) {
              return x.getBBox();
            });
          width = d3.max(
            z.map(function (x) {
              return x.width;
            })
          );
          margin = margin * width;
          width = width + 2 * margin;
          height = d3.max(
            z.map(function (x) {
              return x.height + margin / 2;
            })
          );

          // cleanup
          d3.selectAll(".tmp").remove();
          rescale = false;
        }
      }
      return menu;
    },
    wrap(texts, width) {
      texts.each(function () {
        var text = d3.select(this),
          words = text.text().split(/\s+/).reverse(),
          word,
          line = [],
          lineWordCount = 0,
          lines = [],
          lineNumber = 0,
          lineHeight = 1.1, // ems
          x = text.attr("x"),
          y = text.attr("y"),
          dy = 0, //parseFloat(text.attr("dy")),
          tspan = text
            .text(null)
            .append("tspan")
            .attr("x", x)
            .attr("y", y)
            .attr("dy", dy + "em");
        while ((word = words.pop())) {
          line.push(word);
          lineWordCount++;
          tspan.text(line.join(" "));
          if (
            tspan.node().getComputedTextLength() > width &&
            lineWordCount > 1
          ) {
            line.pop();
            lines.push(line.join(" "));
            line = [word];
            lineWordCount = 1;
          }
        }
        lines.push(line.join(" "));
        tspan.text(null);
        lines = lines.reverse();
        dy = -0.5 - lines.length / 2 - 0.2;
        while ((line = lines.pop())) {
          tspan = text
            .append("tspan")
            .attr("x", x)
            .attr("y", y)
            .attr("dy", ++lineNumber * lineHeight + dy + "em")
            .text(line);
        }
      });
    },
    submitLink() {
      this.addLink({
        link: this.linkToSubmit,
        modelId: this.$route.params.modelId,
      });
      this.$emit("close");
    },
    async handleSelectedNodeIdChange() {
      // wait until currentModel is defined
      while (
        !this.currentModel // define the condition as you like
      )
        await new Promise((resolve) => setTimeout(resolve, 200));

      // highlight the selected node
      const nodesLayer = this.selections.nodesLayer || this.selections.graph;
      const circles = nodesLayer.selectAll("circle");
      circles.classed("selected", false);
      circles
        .filter((circle) => circle.id == this.selectedNodeId)
        .classed("selected", true);
    },

    async findNodeGroupAndExpand(nodeId) {
      const foundNodeGroup =
        this.currentModel.nodeGroups !== undefined
          ? this.currentModel.nodeGroups.find((group) =>
              group.nodeIds.includes(nodeId)
            )
          : null;
      if (foundNodeGroup) {
        await this.expandGroup(foundNodeGroup.id);
        {
          useUiStore(this.$pinia).setSelectedNodeGroupId(foundNodeGroup.id);
        }
      } else {
        //if nodeId is not a group node
        useUiStore(this.$pinia).setSelectedNodeGroupId(null);
      }
    },

    async expandGroup(groupId) {
      if (!this.expandedNodeGroups.includes(groupId)) {
        let expandedNodeGroups = [...this.expandedNodeGroups];
        expandedNodeGroups.push(groupId);
        this.expandedNodeGroups = expandedNodeGroups;
      }
    },
  },

  watch: {
    forceProperties: {
      handler(newForce) {
        this.updateForces();
      },
      deep: true,
    },

    selectedNodeId: {
      // This is for responding to search and also store-calculator setting the selectedNodeId
      // when reporting an error.
      async handler() {
        // only findNodeGroupAndExpand if not contextMenuClick and selectedNode is not a groupNode
        if (
          this.lastClickType != "contextMenuClick" &&
          (this.currentModel.nodeGroups || []).find(
            (ng) => ng.id == this.selectedNodeId
          ) == undefined
          //selectedNodeId.length < 36
          //group nodes have id length of 36 characters
        ) {
          await this.findNodeGroupAndExpand(this.selectedNodeId);
        }
        this.lastClickType = null;
        this.handleSelectedNodeIdChange();
      },
    },

    selectedNodeGroupId: {
      async handler() {
        this.selectedNodeGroup = await this.nodeGroups.find(
          (ng) => ng.id == this.selectedNodeGroupId
        );
      },
    },

    selectedNodeGroup: {
      deep: true,
      handler() {
        this.updateNodeClassAndText(true, 0.001);
      },
    },

    nodeGroups: {
      deep: true,
      handler(nodeGroups) {
        if (nodeGroups && this.selectedNodeGroup) {
          let nodeGroup = nodeGroups.find(
            (ng) => ng.id == this.selectedNodeGroup.id
          );
          if (nodeGroup) {
            this.selectedNodeGroup = nodeGroup;
            useUiStore(this.$pinia).setSelectedNodeGroupId(nodeGroup.id);
          } else {
            useUiStore(this.$pinia).setSelectedNodeGroupId(null);
          }
        }
        this.prepD3DataAndUpdate();
      },
    },

    // watcher for store nodes
    nodes: {
      immediate: true,
      deep: true,
      handler(/*newNodes, oldNodes*/) {
        //console.log('nodes changed');
        if (this.nodes && this.currentModel) {
          //console.log('nodes watcher calling prepD3DataAndUpdate')
          this.prepD3DataAndUpdate();
        }
      },
    },

    links: {
      immediate: true,
      deep: true,
      handler(newLinks, oldLinks) {
        this.prepD3DataAndUpdate();
      },
    },

    // watcher for circularNodeIds
    circularNodeIds: {
      immediate: true,
      deep: true,
      handler() {
        this.prepD3DataAndUpdate();
      },
    },

    roleNodesMap: {
      deep: true,
      handler() {
        if (this.selections && this.selections.graph && this.d3Data.nodes.length) {
          this.updateNodeClassAndText(false);
        }
      },
    },

    expandedNodeGroups: {
      immediate: true,
      deep: true,
      handler(newExpandedGroups, oldExpandedGroups) {
        if (this.nodes && this.currentModel && oldExpandedGroups) {
          let idOfNodeGroupToSelect;
          let newlyExpandedGroups = newExpandedGroups.filter(
            (g) => !oldExpandedGroups.includes(g)
          );
          let newlyExpandedGroupId = newlyExpandedGroups[0]; //at most one match expected

          let newlyCollapsedGroups = oldExpandedGroups.filter(
            (g) => !newExpandedGroups.includes(g)
          );
          let newlyCollapsedGroupId = newlyCollapsedGroups[0]; //at most one match expected

          //set newly expanded or collapsed group as selected group
          if (newlyExpandedGroupId)
            idOfNodeGroupToSelect = newlyExpandedGroupId;
          if (newlyCollapsedGroupId)
            idOfNodeGroupToSelect = newlyCollapsedGroupId;
          let nodeGroupToSelect = (this.currentModel.nodeGroups || []).find(
            (ng) => ng.id == idOfNodeGroupToSelect
          );
          if (nodeGroupToSelect) {
            useUiStore(this.$pinia).setSelectedNodeGroupId(nodeGroupToSelect.id);
          }

          //notify prepD3DataAndUpdate with newly expanded or collapsed node group
          this.prepD3DataAndUpdate({
            newlyExpandedGroupId,
            newlyCollapsedGroupId,
            isGroupToggle: true
          });
        }
      },
    },
  },
};
</script>

<style>
.dependency-graph-container {
  --graph-canvas-bg: #f8fafc;
  --graph-dot-color: rgba(100, 116, 139, 0.24);
  --graph-link-stroke: rgba(71, 85, 105, 0.58);
  --graph-link-highlight: #0284c7;
  --graph-link-unused: rgba(239, 68, 68, 0.68);
  --graph-link-relaxed: rgba(148, 163, 184, 0.42);
  --graph-link-unused-relaxed: rgba(248, 113, 113, 0.4);
  --graph-circular-stroke: #f59e0b;
  --graph-node-input-start: rgba(16, 185, 129, 0.24);
  --graph-node-input-end: rgba(5, 150, 105, 0.12);
  --graph-node-input-stroke: rgba(5, 150, 105, 0.72);
  --graph-node-stock-start: rgba(14, 165, 233, 0.26);
  --graph-node-stock-end: rgba(2, 132, 199, 0.12);
  --graph-node-stock-stroke: rgba(2, 132, 199, 0.75);
  --graph-node-output-start: rgba(139, 92, 246, 0.24);
  --graph-node-output-end: rgba(109, 40, 217, 0.12);
  --graph-node-output-stroke: rgba(109, 40, 217, 0.72);
  --graph-node-role-start: rgba(245, 158, 11, 0.26);
  --graph-node-role-end: rgba(217, 119, 6, 0.12);
  --graph-node-role-stroke: rgba(217, 119, 6, 0.85);
  --graph-node-unlinked-start: rgba(148, 163, 184, 0.22);
  --graph-node-unlinked-end: rgba(100, 116, 139, 0.1);
  --graph-node-unlinked-stroke: rgba(100, 116, 139, 0.55);
  --graph-node-group-start: rgba(226, 232, 240, 0.6);
  --graph-node-group-end: rgba(203, 213, 225, 0.35);
  --graph-node-group-stroke: rgba(71, 85, 105, 0.65);
  --graph-node-warn-stroke: #ef4444;
  --graph-node-group-selected: #0284c7;
  --graph-node-selected-stroke: #0284c7;
  --graph-badge-input-bg: #059669;
  --graph-badge-stock-bg: #0284c7;
  --graph-badge-output-bg: #7c3aed;
  --graph-badge-role-bg: #d97706;
  --graph-badge-group-bg: #475569;
  --graph-badge-unlinked-bg: #64748b;
  --graph-pill-bg: rgba(255, 255, 255, 0.88);
  --graph-pill-border: rgba(148, 163, 184, 0.34);
  --graph-label-text: #0f172a;
  --graph-legend-text: #334155;
  --graph-menu-bg: rgba(255, 255, 255, 0.96);
  --graph-menu-hover: rgba(14, 165, 233, 0.12);
  --graph-menu-border: rgba(148, 163, 184, 0.35);
  --graph-menu-text: #0f172a;
  background: var(--graph-canvas-bg);
  transition: background-color 0.25s ease;
}

.dependency-graph-container.is-dark,
body.body--dark .dependency-graph-container {
  --graph-canvas-bg: #0b1120;
  --graph-dot-color: rgba(148, 163, 184, 0.22);
  --graph-link-stroke: rgba(148, 163, 184, 0.56);
  --graph-link-highlight: #38bdf8;
  --graph-link-unused: rgba(248, 113, 113, 0.72);
  --graph-link-relaxed: rgba(100, 116, 139, 0.42);
  --graph-link-unused-relaxed: rgba(248, 113, 113, 0.36);
  --graph-circular-stroke: #fbbf24;
  --graph-node-input-start: rgba(16, 185, 129, 0.32);
  --graph-node-input-end: rgba(6, 78, 59, 0.36);
  --graph-node-input-stroke: rgba(52, 211, 153, 0.78);
  --graph-node-stock-start: rgba(56, 189, 248, 0.32);
  --graph-node-stock-end: rgba(12, 74, 110, 0.38);
  --graph-node-stock-stroke: rgba(56, 189, 248, 0.8);
  --graph-node-output-start: rgba(167, 139, 250, 0.32);
  --graph-node-output-end: rgba(76, 29, 149, 0.36);
  --graph-node-output-stroke: rgba(167, 139, 250, 0.78);
  --graph-node-role-start: rgba(251, 191, 36, 0.32);
  --graph-node-role-end: rgba(120, 53, 15, 0.38);
  --graph-node-role-stroke: rgba(251, 191, 36, 0.85);
  --graph-node-unlinked-start: rgba(148, 163, 184, 0.24);
  --graph-node-unlinked-end: rgba(30, 41, 59, 0.45);
  --graph-node-unlinked-stroke: rgba(148, 163, 184, 0.55);
  --graph-node-group-start: rgba(51, 65, 85, 0.55);
  --graph-node-group-end: rgba(15, 23, 42, 0.65);
  --graph-node-group-stroke: rgba(148, 163, 184, 0.65);
  --graph-node-warn-stroke: #f87171;
  --graph-node-group-selected: #38bdf8;
  --graph-node-selected-stroke: #38bdf8;
  --graph-badge-input-bg: #10b981;
  --graph-badge-stock-bg: #0ea5e9;
  --graph-badge-output-bg: #8b5cf6;
  --graph-badge-role-bg: #f59e0b;
  --graph-badge-group-bg: #64748b;
  --graph-badge-unlinked-bg: #475569;
  --graph-pill-bg: rgba(15, 23, 42, 0.82);
  --graph-pill-border: rgba(148, 163, 184, 0.28);
  --graph-label-text: #f1f5f9;
  --graph-legend-text: #cbd5e1;
  --graph-menu-bg: rgba(15, 23, 42, 0.95);
  --graph-menu-hover: rgba(56, 189, 248, 0.16);
  --graph-menu-border: rgba(148, 163, 184, 0.28);
  --graph-menu-text: #f1f5f9;
}

@media (prefers-color-scheme: dark) {
  body:not(.body--light) .dependency-graph-container {
    --graph-canvas-bg: #0b1120;
    --graph-dot-color: rgba(148, 163, 184, 0.22);
    --graph-link-stroke: rgba(148, 163, 184, 0.56);
    --graph-link-highlight: #38bdf8;
    --graph-link-unused: rgba(248, 113, 113, 0.72);
    --graph-link-relaxed: rgba(100, 116, 139, 0.42);
    --graph-link-unused-relaxed: rgba(248, 113, 113, 0.36);
    --graph-circular-stroke: #fbbf24;
    --graph-pill-bg: rgba(15, 23, 42, 0.82);
    --graph-pill-border: rgba(148, 163, 184, 0.28);
    --graph-label-text: #f1f5f9;
    --graph-legend-text: #cbd5e1;
  }
}

.dependency-graph-container.is-dark .glass-panel,
body.body--dark .dependency-graph-container .glass-panel {
  background: rgba(15, 23, 42, 0.82) !important;
  border-color: rgba(148, 163, 184, 0.22);
  color: #e2e8f0;
}

.dependency-graph-container .canvas-dot {
  fill: var(--graph-dot-color);
}

.dependency-graph-container .node-grad-input-start { stop-color: var(--graph-node-input-start); }
.dependency-graph-container .node-grad-input-end { stop-color: var(--graph-node-input-end); }
.dependency-graph-container .node-grad-stock-start { stop-color: var(--graph-node-stock-start); }
.dependency-graph-container .node-grad-stock-end { stop-color: var(--graph-node-stock-end); }
.dependency-graph-container .node-grad-output-start { stop-color: var(--graph-node-output-start); }
.dependency-graph-container .node-grad-output-end { stop-color: var(--graph-node-output-end); }
.dependency-graph-container .node-grad-role-start { stop-color: var(--graph-node-role-start); }
.dependency-graph-container .node-grad-role-end { stop-color: var(--graph-node-role-end); }
.dependency-graph-container .node-grad-unlinked-start { stop-color: var(--graph-node-unlinked-start); }
.dependency-graph-container .node-grad-unlinked-end { stop-color: var(--graph-node-unlinked-end); }
.dependency-graph-container .node-grad-group-start { stop-color: var(--graph-node-group-start); }
.dependency-graph-container .node-grad-group-end { stop-color: var(--graph-node-group-end); }

.dependency-graph-container .graph-marker-path.marker-default { fill: var(--graph-link-stroke); }
.dependency-graph-container .graph-marker-path.marker-highlight { fill: var(--graph-link-highlight); }
.dependency-graph-container .graph-marker-path.marker-unused { fill: var(--graph-link-unused); }
.dependency-graph-container .graph-marker-path.marker-relaxed { fill: var(--graph-link-relaxed); }
.dependency-graph-container .graph-marker-path.marker-unused-relaxed { fill: var(--graph-link-unused-relaxed); }
.dependency-graph-container .graph-marker-path.marker-circular { fill: var(--graph-circular-stroke); }

.dependency-graph-container .faded {
  opacity: 0.1;
  transition: opacity 0.25s ease;
}
.dependency-graph-container .highlight {
  opacity: 1;
}

.dependency-graph-container path.link {
  fill: none;
  stroke: var(--graph-link-stroke);
  stroke-width: 1.75px;
  stroke-linecap: round;
  shape-rendering: geometricPrecision;
  transition: stroke 0.2s ease, stroke-width 0.2s ease, opacity 0.25s ease;
}
.dependency-graph-container path.link.faded {
  opacity: 0.08;
}
.dependency-graph-container path.link.highlight {
  stroke: var(--graph-link-highlight);
  stroke-width: 2px;
  opacity: 1;
}
.dependency-graph-container path.link.nonBlocking {
  stroke-dasharray: 5, 4;
  stroke-width: 1.5px;
}
.dependency-graph-container path.link.unused {
  stroke: var(--graph-link-unused);
  stroke-width: 1.5px;
}
.dependency-graph-container path.link.relaxed {
  stroke: var(--graph-link-relaxed);
  stroke-width: 1.5px;
}
.dependency-graph-container path.link.unused.relaxed {
  stroke: var(--graph-link-unused-relaxed);
  stroke-width: 1.5px;
}
.dependency-graph-container path.link.inCircularDependency {
  stroke: var(--graph-circular-stroke);
  stroke-width: 2px;
  filter: url(#graph-amber-glow);
  animation: graphCircularPulse 2.2s ease-in-out infinite;
}

.dependency-graph-container circle.factor-node {
  stroke-width: 1.5px;
  filter: url(#graph-node-shadow);
  cursor: pointer;
  transition: stroke-width 0.2s ease, opacity 0.25s ease, filter 0.2s ease;
}
.dependency-graph-container circle.factor-node.unlinked {
  fill: url(#nodeGradUnlinked);
  stroke: var(--graph-node-unlinked-stroke);
}
.dependency-graph-container circle.factor-node.state {
  fill: url(#nodeGradStock);
  stroke: var(--graph-node-stock-stroke);
}
.dependency-graph-container circle.factor-node.output {
  fill: url(#nodeGradOutput);
  stroke: var(--graph-node-output-stroke);
}
.dependency-graph-container circle.factor-node.input {
  fill: url(#nodeGradInput);
  stroke: var(--graph-node-input-stroke);
}
.dependency-graph-container circle.factor-node.group {
  fill: url(#nodeGradGroup);
  stroke: var(--graph-node-group-stroke);
  stroke-dasharray: 4, 3;
}
.dependency-graph-container circle.factor-node.role-key {
  fill: url(#nodeGradRole);
  stroke: var(--graph-node-role-stroke);
  stroke-width: 2px;
}
.dependency-graph-container circle.factor-node.new,
.dependency-graph-container circle.factor-node.noFormula,
.dependency-graph-container circle.factor-node.selfBlocking {
  stroke-width: 2px;
  stroke: var(--graph-node-warn-stroke);
}
.dependency-graph-container circle.factor-node.inCircularDependency {
  stroke-width: 2px;
  stroke: var(--graph-circular-stroke);
  filter: url(#graph-amber-glow);
  animation: graphCircularNodePulse 2.2s ease-in-out infinite;
}
.dependency-graph-container circle.factor-node.nodeGroupSelected {
  stroke: var(--graph-node-group-selected);
  stroke-width: 2px;
}
.dependency-graph-container circle.factor-node.selected {
  stroke: var(--graph-node-selected-stroke);
  animation: graphNodeSelected 1.2s infinite alternate ease-in-out;
}

.dependency-graph-container .node-role-badge {
  pointer-events: none;
  transition: opacity 0.25s ease;
}
.dependency-graph-container .role-badge-pill {
  fill: var(--graph-badge-unlinked-bg);
  stroke: var(--graph-canvas-bg);
  stroke-width: 1.5px;
}
.dependency-graph-container .node-role-badge.role-input .role-badge-pill { fill: var(--graph-badge-input-bg); }
.dependency-graph-container .node-role-badge.role-stock .role-badge-pill { fill: var(--graph-badge-stock-bg); }
.dependency-graph-container .node-role-badge.role-output .role-badge-pill { fill: var(--graph-badge-output-bg); }
.dependency-graph-container .node-role-badge.role-key .role-badge-pill { fill: var(--graph-badge-role-bg); }
.dependency-graph-container .node-role-badge.role-group .role-badge-pill { fill: var(--graph-badge-group-bg); }
.dependency-graph-container .node-role-badge.role-unlinked .role-badge-pill { fill: var(--graph-badge-unlinked-bg); }

.dependency-graph-container .role-badge-icon {
  fill: none;
  stroke: #ffffff;
  stroke-width: 1.4px;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.dependency-graph-container .node-role-badge.role-key .role-badge-icon,
.dependency-graph-container .node-role-badge.role-group .role-badge-icon {
  fill: #ffffff;
  stroke: none;
}

.dependency-graph-container line.node-label-leader {
  stroke: var(--graph-pill-border);
  stroke-width: 1.25px;
  stroke-linecap: round;
  pointer-events: none;
}

.dependency-graph-container rect.node-label-pill {
  fill: var(--graph-pill-bg);
  stroke: var(--graph-pill-border);
  stroke-width: 0.75px;
  pointer-events: none;
  transition: opacity 0.25s ease;
}
.dependency-graph-container rect.node-label-pill.inCircularDependency {
  stroke: var(--graph-circular-stroke);
}

.dependency-graph-container text.node-label {
  font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", "PingFang TC", "Microsoft JhengHei", "Noto Sans TC", sans-serif;
  font-size: 11px;
  font-weight: 500;
  letter-spacing: -0.01em;
  dominant-baseline: central;
  fill: var(--graph-label-text);
  pointer-events: none;
  user-select: none;
}

.dependency-graph-container .context-menu-rect {
  fill: var(--graph-menu-bg);
  stroke: var(--graph-menu-border);
  stroke-width: 1px;
}
.dependency-graph-container .menu-entry:hover .context-menu-rect {
  fill: var(--graph-menu-hover);
}
.dependency-graph-container .context-menu-text {
  fill: var(--graph-menu-text);
  font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 13px;
  font-weight: 500;
  pointer-events: none;
}

.graph-legend {
  position: absolute;
  bottom: 12px;
  left: 12px;
  z-index: 9;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  max-width: calc(100% - 24px);
  padding: 5px 12px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  color: var(--graph-legend-text);
}
.graph-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}
.graph-legend-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  display: inline-block;
}
.graph-legend-dot.legend-input { background: var(--graph-badge-input-bg); }
.graph-legend-dot.legend-stock { background: var(--graph-badge-stock-bg); }
.graph-legend-dot.legend-output { background: var(--graph-badge-output-bg); }
.graph-legend-dot.legend-role { background: var(--graph-badge-role-bg); }
.graph-legend-dot.legend-circular {
  background: var(--graph-circular-stroke);
  box-shadow: 0 0 6px var(--graph-circular-stroke);
}

@keyframes graphNodeSelected {
  from {
    stroke-width: 3.5px;
  }
  to {
    stroke-width: 1.75px;
  }
}

@keyframes graphCircularPulse {
  0%, 100% {
    stroke-opacity: 0.78;
    stroke-width: 1.8px;
  }
  50% {
    stroke-opacity: 1;
    stroke-width: 2.4px;
  }
}

@keyframes graphCircularNodePulse {
  0%, 100% {
    stroke-opacity: 0.78;
  }
  50% {
    stroke-opacity: 1;
  }
}

@media (prefers-reduced-motion: reduce) {
  .dependency-graph-container path.link.inCircularDependency,
  .dependency-graph-container circle.factor-node.inCircularDependency,
  .dependency-graph-container circle.factor-node.selected {
    animation: none;
  }
}
</style>
