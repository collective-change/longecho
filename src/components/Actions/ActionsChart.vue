<template>
  <div
    ref="matrixContainer"
    class="actions-matrix-container"
    :class="{ 'is-dark': isDarkMode }"
    :data-theme="isDarkMode ? 'dark' : 'light'"
  >
    <div id="actionsChart" ref="chartMount" class="actions-matrix-canvas"></div>

    <div
      v-if="hoveredAction && hoveredMetrics"
      ref="hoverCard"
      class="actions-matrix-hover-card"
      data-testid="actions-matrix-hover-card"
      role="tooltip"
      :data-placement="cardPosition.placement"
      :style="hoverCardStyle"
    >
      <div class="hover-card-header">
        <div class="hover-card-title">{{ hoveredMetrics.title }}</div>
        <span
          v-if="hoveredMetrics.isHighLeverage"
          class="hover-card-zone-badge"
          data-testid="hover-card-high-leverage-badge"
        >
          {{ $t("actionsMatrixHighLeverageQuad") }}
        </span>
      </div>

      <div class="hover-card-metrics-grid">
        <div class="hover-card-metric">
          <span class="hover-card-metric-label">{{ $t("Leverage") }}</span>
          <span class="hover-card-metric-value" data-testid="hover-card-leverage">
            {{ hoveredMetrics.leverage }}
          </span>
        </div>

        <div class="hover-card-metric">
          <span class="hover-card-metric-label">{{ $t("actionsMatrixSroi") }}</span>
          <span class="hover-card-metric-value" data-testid="hover-card-sroi">
            {{ hoveredMetrics.sroi }}
          </span>
        </div>

        <div class="hover-card-metric">
          <span class="hover-card-metric-label">{{ $t("actionsMatrixDirectCost") }}</span>
          <span class="hover-card-metric-value" data-testid="hover-card-direct-cost">
            {{ hoveredMetrics.directCost }}
          </span>
        </div>

        <div class="hover-card-metric">
          <span class="hover-card-metric-label">{{ $t("actionsMatrixHours") }}</span>
          <span class="hover-card-metric-value" data-testid="hover-card-hours">
            {{ hoveredMetrics.hours }} {{ $t("actionsMatrixHoursUnit") }}
          </span>
        </div>
      </div>

      <div
        v-if="hoveredMetrics.blocksCount > 0 || hoveredMetrics.blockedByCount > 0"
        class="hover-card-deps"
      >
        <span
          v-if="hoveredMetrics.blocksCount > 0"
          class="hover-card-dep-pill hover-card-dep-blocks"
          data-testid="hover-card-blocks"
        >
          {{ $t("actionsMatrixBlocksCount", { count: hoveredMetrics.blocksCount }) }}
        </span>
        <span
          v-if="hoveredMetrics.blockedByCount > 0"
          class="hover-card-dep-pill hover-card-dep-blocked-by"
          data-testid="hover-card-blocked-by"
        >
          {{ $t("actionsMatrixBlockedByCount", { count: hoveredMetrics.blockedByCount }) }}
        </span>
      </div>
    </div>
  </div>
</template>

<script>
import { pickState } from "@/store/pinia-helpers";
import { useActionsStore } from "@/store/store-actions";
import { useUiActionStore } from "@/store/store-uiAction";
import { useUiStore } from "@/store/store-ui";
import { useOrgsStore } from "@/store/store-orgs";
import { formatNumber } from "@/utils/util-formatNumber";
import { isFeatureEnabled } from "@/utils/featureFlags";
import { logger } from "@/utils/logger";
import {
  getDirectCost,
  computeNodeRadius,
  computeAdaptiveFlowpath,
  computeQuadMatrixLayout,
  computeFloatingCardPosition,
  extractActionMetrics
} from "@/utils/actionsMatrixGeometry";
import * as d3 from "d3";

const SVG_WIDTH = 1000;
const SVG_HEIGHT = 580;
const MARGIN = { top: 44, right: 56, bottom: 58, left: 64 };
const PLOT_WIDTH = SVG_WIDTH - MARGIN.left - MARGIN.right;
const PLOT_HEIGHT = SVG_HEIGHT - MARGIN.top - MARGIN.bottom;
const AXIS_BUFFER = 0.1;
const MIN_NODE_RADIUS = 14;
const MAX_NODE_RADIUS = 46;
const CARD_WIDTH = 272;
const CARD_HEIGHT = 176;

export default {
  name: "ActionsChart",

  data() {
    return {
      svgInner: null,
      svgWidth: SVG_WIDTH,
      svgHeight: SVG_HEIGHT,
      plotWidth: PLOT_WIDTH,
      plotHeight: PLOT_HEIGHT,
      hoveredAction: null,
      hoveredNodePosition: null,
      cardPosition: { left: 16, top: 16, placement: "right" },
      domainBounds: {
        minEffort: 1,
        maxEffort: 100,
        minLeverage: 1,
        maxLeverage: 100,
        maxCost: 1
      },
      renderedNodes: [],
      renderedLinks: []
    };
  },

  computed: {
    ...pickState(useActionsStore, ["matchingActions", "blockingRelationshipsOfMatchingActions"]),
    ...pickState(useUiActionStore, ["uiActionChanged"]),
    ...pickState(useUiStore, ["selectedActionId"]),
    ...pickState(useOrgsStore, ["currentOrg"]),

    isDarkMode() {
      return Boolean(this.$q?.dark?.isActive);
    },

    useQuadMatrix() {
      return isFeatureEnabled(
        "actionsMatrixRedesign",
        { orgId: this.currentOrg?.id },
        true
      );
    },

    chartableActions() {
      if (!this.blockingRelationshipsOfMatchingActions) {
        return [];
      }
      return (this.matchingActions || [])
        .filter(
          (action) =>
            action &&
            action.actionLeverage > 0 &&
            Number.isFinite(action.actionLeverage) &&
            action.estEffortHrs > 0 &&
            Number.isFinite(action.estEffortHrs)
        )
        .sort((a, b) => getDirectCost(b) - getDirectCost(a));
    },

    hoveredMetrics() {
      if (!this.hoveredAction) {
        return null;
      }
      const actionId = this.hoveredAction.id;
      const relationships = this.blockingRelationshipsOfMatchingActions || [];
      let blocksCount = 0;
      let blockedByCount = 0;
      for (const rel of relationships) {
        if (rel.blockerId == actionId) blocksCount += 1;
        if (rel.blockeeId == actionId) blockedByCount += 1;
      }

      const quadLayout = computeQuadMatrixLayout(this.plotWidth, this.plotHeight);
      const nodeMeta = this.renderedNodes.find((n) => n.id == actionId);
      const isHighLeverage = nodeMeta
        ? nodeMeta.cx <= quadLayout.midX && nodeMeta.cy <= quadLayout.midY
        : false;

      return extractActionMetrics(this.hoveredAction, {
        currency: this.currentOrg?.currency || "",
        blocksCount,
        blockedByCount,
        isHighLeverage
      });
    },

    hoverCardStyle() {
      return {
        left: `${this.cardPosition.left}px`,
        top: `${this.cardPosition.top}px`,
        width: `${CARD_WIDTH}px`
      };
    }
  },

  mounted() {
    this.initSvg();
    this.updateActionsChart();
  },

  beforeUnmount() {
    this.hoveredAction = null;
    this.hoveredNodePosition = null;
    if (this.$refs.chartMount) {
      d3.select(this.$refs.chartMount).selectAll("*").remove();
    }
    this.svgInner = null;
  },

  methods: {
    formatNumber,
    getDirectCost,

    initSvg() {
      const mountEl = this.$refs.chartMount || "#actionsChart";
      d3.select(mountEl).selectAll("*").remove();

      const svg = d3
        .select(mountEl)
        .append("svg")
        .attr("id", "actionsChartSvg")
        .attr("viewBox", `0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`)
        .attr("preserveAspectRatio", "xMidYMid meet")
        .style("width", "100%")
        .style("max-width", "100%")
        .style("height", "auto")
        .style("display", "block");

      const defs = svg.append("defs");
      this.buildSvgDefs(defs);

      this.svgInner = svg
        .append("g")
        .attr("class", "matrix-root")
        .attr("transform", `translate(${MARGIN.left},${MARGIN.top})`);

      // 1. Quad-matrix background layer
      const bgLayer = this.svgInner.append("g").attr("class", "matrix-bg-layer");
      bgLayer
        .append("rect")
        .attr("class", "matrix-surface")
        .attr("x", 0)
        .attr("y", 0)
        .attr("width", PLOT_WIDTH)
        .attr("height", PLOT_HEIGHT)
        .attr("rx", 12)
        .attr("ry", 12);

      const quadLayout = computeQuadMatrixLayout(PLOT_WIDTH, PLOT_HEIGHT);
      const q = quadLayout.quadrants;

      bgLayer
        .append("rect")
        .attr("class", "quadrant-rect quadrant-high-leverage")
        .attr("x", q.highLeverage.x)
        .attr("y", q.highLeverage.y)
        .attr("width", q.highLeverage.width)
        .attr("height", q.highLeverage.height)
        .attr("fill", "url(#highLeverageQuadGradient)");

      bgLayer
        .append("rect")
        .attr("class", "quadrant-rect quadrant-strategic-bets")
        .attr("x", q.strategicBets.x)
        .attr("y", q.strategicBets.y)
        .attr("width", q.strategicBets.width)
        .attr("height", q.strategicBets.height);

      bgLayer
        .append("rect")
        .attr("class", "quadrant-rect quadrant-quick-tasks")
        .attr("x", q.quickTasks.x)
        .attr("y", q.quickTasks.y)
        .attr("width", q.quickTasks.width)
        .attr("height", q.quickTasks.height);

      bgLayer
        .append("rect")
        .attr("class", "quadrant-rect quadrant-low-priority")
        .attr("x", q.lowPriority.x)
        .attr("y", q.lowPriority.y)
        .attr("width", q.lowPriority.width)
        .attr("height", q.lowPriority.height);

      bgLayer.append("g").attr("class", "matrix-grid matrix-grid-x");
      bgLayer.append("g").attr("class", "matrix-grid matrix-grid-y");

      bgLayer
        .append("line")
        .attr("class", "quadrant-divider quadrant-divider-v")
        .attr("x1", quadLayout.midX)
        .attr("y1", 0)
        .attr("x2", quadLayout.midX)
        .attr("y2", PLOT_HEIGHT);

      bgLayer
        .append("line")
        .attr("class", "quadrant-divider quadrant-divider-h")
        .attr("x1", 0)
        .attr("y1", quadLayout.midY)
        .attr("x2", PLOT_WIDTH)
        .attr("y2", quadLayout.midY);

      bgLayer
        .append("text")
        .attr("class", "quadrant-label quadrant-label-hl")
        .attr("x", 16)
        .attr("y", 24)
        .text(this.$t("actionsMatrixHighLeverageQuad"));

      // 2. Axes layer
      const axesLayer = this.svgInner.append("g").attr("class", "axes-layer");
      axesLayer
        .append("g")
        .attr("class", "x axis")
        .attr("transform", `translate(0,${PLOT_HEIGHT})`);
      axesLayer.append("g").attr("class", "y axis");

      axesLayer
        .append("text")
        .attr("class", "axis-label axis-label-x")
        .attr("text-anchor", "end")
        .attr("x", PLOT_WIDTH)
        .attr("y", PLOT_HEIGHT + 42)
        .text(this.$t("Remaining work hours"));

      axesLayer
        .append("text")
        .attr("class", "axis-label axis-label-y")
        .attr("text-anchor", "start")
        .attr("x", 0)
        .attr("y", -18)
        .text(this.$t("Leverage"));

      // 3. Flowpaths layer
      this.svgInner.append("g").attr("class", "links-layer");

      // 4. Glassmorphic nodes layer
      this.svgInner.append("g").attr("class", "nodes-layer");
    },

    buildSvgDefs(defs) {
      // High-leverage quadrant ambient gradient
      const hlQuadGrad = defs
        .append("linearGradient")
        .attr("id", "highLeverageQuadGradient")
        .attr("x1", "0%")
        .attr("y1", "0%")
        .attr("x2", "100%")
        .attr("y2", "100%");
      hlQuadGrad
        .append("stop")
        .attr("offset", "0%")
        .attr("class", "hl-quad-stop-start");
      hlQuadGrad
        .append("stop")
        .attr("offset", "100%")
        .attr("class", "hl-quad-stop-end");

      // Sleek glassmorphic linear gradients (resting, hover, selected)
      const createGlassGradient = (id, stopClassPrefix) => {
        const grad = defs
          .append("linearGradient")
          .attr("id", id)
          .attr("x1", "15%")
          .attr("y1", "10%")
          .attr("x2", "85%")
          .attr("y2", "90%");
        grad.append("stop").attr("offset", "0%").attr("class", `${stopClassPrefix}-start`);
        grad.append("stop").attr("offset", "55%").attr("class", `${stopClassPrefix}-mid`);
        grad.append("stop").attr("offset", "100%").attr("class", `${stopClassPrefix}-end`);
      };

      createGlassGradient("nodeGlassGradient", "glass-stop");
      createGlassGradient("nodeGlassHoverGradient", "glass-hover-stop");
      createGlassGradient("nodeGlassSelectedGradient", "glass-selected-stop");

      // Subtle ambient glow filter for selected / illuminated nodes
      const glowFilter = defs
        .append("filter")
        .attr("id", "nodeAmbientGlow")
        .attr("x", "-50%")
        .attr("y", "-50%")
        .attr("width", "200%")
        .attr("height", "200%");
      glowFilter
        .append("feGaussianBlur")
        .attr("in", "SourceGraphic")
        .attr("stdDeviation", "4.5")
        .attr("result", "blur");
      const merge = glowFilter.append("feMerge");
      merge.append("feMergeNode").attr("in", "blur");
      merge.append("feMergeNode").attr("in", "SourceGraphic");

      // Smooth tapered arrowheads for fluid 1.5px directed flowpaths
      const createArrowMarker = (id, markerClass, size) => {
        defs
          .append("svg:marker")
          .attr("id", id)
          .attr("class", markerClass)
          .attr("viewBox", "0 -4 9 8")
          .attr("refX", 7.5)
          .attr("refY", 0)
          .attr("markerUnits", "userSpaceOnUse")
          .attr("markerWidth", size)
          .attr("markerHeight", size)
          .attr("orient", "auto")
          .append("svg:path")
          .attr("d", "M0,-3.2 L8,0 L0,3.2 Q2.2,0 0,-3.2 Z");
      };

      createArrowMarker("flowArrow", "flow-arrow-marker", 9);
      createArrowMarker("flowArrowActive", "flow-arrow-marker-active", 10);
    },

    buildScales(actions) {
      if (!actions || actions.length === 0) {
        this.domainBounds = {
          minEffort: 1,
          maxEffort: 100,
          minLeverage: 1,
          maxLeverage: 100,
          maxCost: 1
        };
      } else {
        const efforts = actions.map((a) => a.estEffortHrs);
        const leverages = actions.map((a) => a.actionLeverage);
        const costs = actions.map((a) => getDirectCost(a));
        this.domainBounds = {
          minEffort: Math.min(...efforts),
          maxEffort: Math.max(...efforts),
          minLeverage: Math.min(...leverages),
          maxLeverage: Math.max(...leverages),
          maxCost: Math.max(1, ...costs)
        };
      }

      const xScale = d3
        .scaleLog()
        .domain([
          this.domainBounds.minEffort / (1 + AXIS_BUFFER),
          this.domainBounds.maxEffort * (1 + AXIS_BUFFER)
        ])
        .range([0, PLOT_WIDTH]);

      const yScale = d3
        .scaleLog()
        .domain([
          this.domainBounds.minLeverage / (1 + AXIS_BUFFER),
          this.domainBounds.maxLeverage * (1 + AXIS_BUFFER)
        ])
        .range([PLOT_HEIGHT, 0]);

      const rScale = (action) =>
        computeNodeRadius(
          getDirectCost(action),
          this.domainBounds.maxCost,
          MIN_NODE_RADIUS,
          MAX_NODE_RADIUS
        );

      return { xScale, yScale, rScale };
    },

    getBlockingLinks(blockingRelationshipsOfMatchingActions, scales = null) {
      if (!Array.isArray(blockingRelationshipsOfMatchingActions) || !scales) {
        return [];
      }
      const nodeById = new Map();
      for (const action of this.chartableActions) {
        nodeById.set(String(action.id), {
          action,
          cx: scales.xScale(action.estEffortHrs),
          cy: scales.yScale(action.actionLeverage),
          r: scales.rScale(action)
        });
      }

      const chartableLinks = [];
      for (const rel of blockingRelationshipsOfMatchingActions) {
        const blockerId = rel?.blockerId != null ? String(rel.blockerId) : "";
        const blockeeId = rel?.blockeeId != null ? String(rel.blockeeId) : "";
        const sourceNode = nodeById.get(blockerId);
        const targetNode = nodeById.get(blockeeId);

        if (!sourceNode && !targetNode) {
          continue;
        }

        const sourceX = sourceNode ? sourceNode.cx : targetNode.cx - 48;
        const sourceY = sourceNode ? sourceNode.cy : targetNode.cy - 48;
        const sourceR = sourceNode ? sourceNode.r : 0;
        const targetX = targetNode ? targetNode.cx : sourceNode.cx + 48;
        const targetY = targetNode ? targetNode.cy : sourceNode.cy + 48;
        const targetR = targetNode ? targetNode.r : 0;

        const path = computeAdaptiveFlowpath({
          sourceX,
          sourceY,
          sourceR,
          targetX,
          targetY,
          targetR,
          clearance: 4
        });

        chartableLinks.push({
          id: `${blockerId}->${blockeeId}`,
          blockerId,
          blockeeId,
          isBlocking: Boolean(rel?.isBlocking),
          d: path.d,
          start: path.start,
          end: path.end
        });
      }
      return chartableLinks;
    },

    bubbleClick(d) {
      if (!d || d.id == null) return;
      const selectNode = () => {
        useUiStore(this.$pinia).setSelectedActionId(d.id);
        this.syncSelectionState();
      };

      if (this.uiActionChanged) {
        this.$q
          .dialog({
            title: "Unsaved changes",
            message: "Any changes you made will be lost. Really switch to another action?",
            cancel: true,
            persistent: true
          })
          .onOk(selectNode);
      } else {
        selectNode();
      }
    },

    syncSelectionState() {
      if (!this.svgInner) return;
      const selectedId = this.selectedActionId;
      const nodeGroups = this.svgInner.selectAll("g.action-node");
      nodeGroups.classed("selected", (td) => td && td.id == selectedId);
      nodeGroups.selectAll("circle.bubble").classed("selected", (td) => td && td.id == selectedId);
    },

    updateCardPositionFromEvent(event, nodeData) {
      const containerEl = this.$refs.matrixContainer;
      const rect =
        containerEl && typeof containerEl.getBoundingClientRect === "function"
          ? containerEl.getBoundingClientRect()
          : { left: 0, top: 0, width: 0, height: 0 };

      const containerWidth = rect.width > 0 ? rect.width : SVG_WIDTH;
      const containerHeight = rect.height > 0 ? rect.height : SVG_HEIGHT;
      const scaleX = containerWidth / SVG_WIDTH;
      const scaleY = containerHeight / SVG_HEIGHT;

      let anchorX = (MARGIN.left + nodeData.cx) * scaleX;
      let anchorY = (MARGIN.top + nodeData.cy) * scaleY;

      if (event && typeof event.clientX === "number" && typeof event.clientY === "number" && rect.width > 0) {
        anchorX = event.clientX - rect.left;
        anchorY = event.clientY - rect.top;
      }

      this.cardPosition = computeFloatingCardPosition({
        anchorX,
        anchorY,
        containerWidth,
        containerHeight,
        cardWidth: CARD_WIDTH,
        cardHeight: CARD_HEIGHT
      });
    },

    highlightNodeRelations(actionId) {
      if (!this.svgInner) return;
      const targetId = String(actionId);
      const neighborIds = new Set([targetId]);

      for (const link of this.renderedLinks) {
        if (link.blockerId === targetId) neighborIds.add(link.blockeeId);
        if (link.blockeeId === targetId) neighborIds.add(link.blockerId);
      }

      this.svgInner
        .selectAll("g.action-node")
        .classed("is-hovered", (d) => String(d.id) === targetId)
        .classed("is-neighbor", (d) => String(d.id) !== targetId && neighborIds.has(String(d.id)))
        .classed("is-dimmed", (d) => !neighborIds.has(String(d.id)));

      this.svgInner
        .selectAll("g.blocking-link-group")
        .classed("is-highlighted", (l) => l.blockerId === targetId || l.blockeeId === targetId)
        .classed("is-dimmed", (l) => l.blockerId !== targetId && l.blockeeId !== targetId)
        .select("path.blockingLink")
        .attr("marker-end", (l) =>
          l.blockerId === targetId || l.blockeeId === targetId
            ? "url(#flowArrowActive)"
            : "url(#flowArrow)"
        );
    },

    highlightLink(link) {
      if (!this.svgInner || !link) return;
      const endpoints = new Set([link.blockerId, link.blockeeId]);

      this.svgInner
        .selectAll("g.action-node")
        .classed("is-neighbor", (d) => endpoints.has(String(d.id)))
        .classed("is-dimmed", (d) => !endpoints.has(String(d.id)));

      this.svgInner
        .selectAll("g.blocking-link-group")
        .classed("is-highlighted", (l) => l.id === link.id)
        .classed("is-dimmed", (l) => l.id !== link.id)
        .select("path.blockingLink")
        .attr("marker-end", (l) => (l.id === link.id ? "url(#flowArrowActive)" : "url(#flowArrow)"));
    },

    clearHighlights() {
      if (!this.svgInner) return;
      this.svgInner
        .selectAll("g.action-node")
        .classed("is-hovered", false)
        .classed("is-neighbor", false)
        .classed("is-dimmed", false);

      this.svgInner
        .selectAll("g.blocking-link-group")
        .classed("is-highlighted", false)
        .classed("is-dimmed", false)
        .select("path.blockingLink")
        .attr("marker-end", "url(#flowArrow)");
    },

    onNodeEnter(event, nodeData) {
      this.hoveredAction = nodeData.action;
      this.hoveredNodePosition = { cx: nodeData.cx, cy: nodeData.cy };
      this.updateCardPositionFromEvent(event, nodeData);
      this.highlightNodeRelations(nodeData.id);
    },

    onNodeMove(event, nodeData) {
      if (!this.hoveredAction || this.hoveredAction.id !== nodeData.id) return;
      this.updateCardPositionFromEvent(event, nodeData);
    },

    onNodeLeave() {
      this.hoveredAction = null;
      this.hoveredNodePosition = null;
      this.clearHighlights();
    },

    updateAxisAndGrid(xScale, yScale) {
      const tickFormat = (d) => formatNumber(d, 2);

      this.svgInner
        .select("g.x.axis")
        .call(d3.axisBottom(xScale).ticks(4).tickFormat(tickFormat));
      this.svgInner
        .select("g.y.axis")
        .call(d3.axisLeft(yScale).ticks(4).tickFormat(tickFormat));

      this.svgInner
        .select("text.axis-label-x")
        .text(this.$t("Remaining work hours"));
      this.svgInner
        .select("text.axis-label-y")
        .text(this.$t("Leverage"));
      this.svgInner
        .select("text.quadrant-label-hl")
        .text(this.$t("actionsMatrixHighLeverageQuad"));

      const bgLayer = this.svgInner.select("g.matrix-bg-layer");
      bgLayer.classed("quad-matrix-enabled", this.useQuadMatrix);

      if (this.useQuadMatrix) {
        bgLayer
          .select("g.matrix-grid-x")
          .call(
            d3
              .axisBottom(xScale)
              .ticks(4)
              .tickSize(PLOT_HEIGHT)
              .tickFormat("")
          )
          .selectAll(".domain")
          .remove();

        bgLayer
          .select("g.matrix-grid-y")
          .call(
            d3
              .axisLeft(yScale)
              .ticks(4)
              .tickSize(-PLOT_WIDTH)
              .tickFormat("")
          )
          .selectAll(".domain")
          .remove();
      }
    },

    updateActionsChart() {
      if (!this.svgInner) return;

      try {
        const actions = this.chartableActions;
        if (
          this.hoveredAction &&
          !actions.some((a) => String(a.id) === String(this.hoveredAction.id))
        ) {
          this.hoveredAction = null;
          this.hoveredNodePosition = null;
          this.clearHighlights();
        }
        const scales = this.buildScales(actions);
        this.updateAxisAndGrid(scales.xScale, scales.yScale);

        const linkData = this.getBlockingLinks(
          this.blockingRelationshipsOfMatchingActions,
          scales
        );
        this.renderedLinks = linkData;

        const linksLayer = this.svgInner.select("g.links-layer");
        const linkGroups = linksLayer
          .selectAll("g.blocking-link-group")
          .data(linkData, (d) => d.id)
          .join((enter) => {
            const g = enter.append("g").attr("class", "blocking-link-group");
            g.append("path").attr("class", "blockingLink");
            g.append("path").attr("class", "blockingLink-hit");
            return g;
          });

        linkGroups
          .select("path.blockingLink")
          .attr("d", (d) => d.d)
          .attr("data-blocker-id", (d) => d.blockerId)
          .attr("data-blockee-id", (d) => d.blockeeId)
          .attr("class", (d) =>
            `blockingLink ${d.isBlocking ? "isblocking" : "notBlocking"}`
          )
          .attr("marker-end", "url(#flowArrow)");

        linkGroups
          .select("path.blockingLink-hit")
          .attr("d", (d) => d.d);

        linkGroups
          .on("mouseenter", (event, d) => this.highlightLink(d))
          .on("mouseleave", () => this.clearHighlights());

        const nodeData = actions.map((action) => ({
          id: action.id,
          action,
          cx: Math.round(scales.xScale(action.estEffortHrs) * 100) / 100,
          cy: Math.round(scales.yScale(action.actionLeverage) * 100) / 100,
          r: scales.rScale(action)
        }));
        this.renderedNodes = nodeData;

        const nodesLayer = this.svgInner.select("g.nodes-layer");
        const nodeGroups = nodesLayer
          .selectAll("g.action-node")
          .data(nodeData, (d) => d.id)
          .join((enter) => {
            const g = enter.append("g").attr("class", "action-node");
            g.append("circle").attr("class", "bubble-halo");
            g.append("circle")
              .attr("class", "bubble")
              .attr("tabindex", "0")
              .attr("role", "button");
            g.append("circle").attr("class", "bubble-rim");
            return g;
          });

        nodeGroups.attr("transform", (d) => `translate(${d.cx},${d.cy})`);

        nodeGroups
          .select("circle.bubble-halo")
          .attr("r", (d) => d.r + 6);

        nodeGroups
          .select("circle.bubble")
          .attr("id", (d) => d.id)
          .attr("data-action-id", (d) => d.id)
          .attr("aria-label", (d) => d.action.title || String(d.id))
          .attr("r", (d) => d.r);

        nodeGroups
          .select("circle.bubble-rim")
          .attr("r", (d) => Math.max(2, d.r - 1.5));

        nodeGroups
          .on("mouseenter", (event, d) => this.onNodeEnter(event, d))
          .on("mousemove", (event, d) => this.onNodeMove(event, d))
          .on("mouseleave", () => this.onNodeLeave())
          .on("focusin", (event, d) => this.onNodeEnter(null, d))
          .on("focusout", () => this.onNodeLeave())
          .on("click", (event, d) => this.bubbleClick(d.action))
          .on("keydown", (event, d) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              this.bubbleClick(d.action);
            }
          });

        this.syncSelectionState();
      } catch (err) {
        logger.error("Failed to render Actions Comparison Matrix", {
          action: "ActionsChart.updateActionsChart",
          error: err?.message || String(err)
        });
      }
    }
  },

  watch: {
    chartableActions() {
      this.updateActionsChart();
    },

    blockingRelationshipsOfMatchingActions() {
      this.updateActionsChart();
    },

    selectedActionId() {
      this.syncSelectionState();
    },

    "$i18n.locale"() {
      this.updateActionsChart();
    }
  }
};
</script>

<style>
.actions-matrix-container {
  position: relative;
  max-width: 100%;
  overflow: hidden;
  border-radius: 14px;

  /* Light Mode Tokens */
  --matrix-surface-bg: rgba(248, 250, 252, 0.85);
  --matrix-surface-border: rgba(148, 163, 184, 0.25);
  --matrix-grid-stroke: rgba(148, 163, 184, 0.16);
  --matrix-divider-stroke: rgba(100, 116, 139, 0.28);
  --matrix-axis-stroke: rgba(100, 116, 139, 0.35);
  --matrix-axis-text: #475569;
  --matrix-axis-label: #334155;

  --matrix-hl-start: rgba(16, 185, 129, 0.14);
  --matrix-hl-end: rgba(59, 130, 246, 0.03);
  --matrix-hl-label: #047857;
  --matrix-quad-muted: rgba(241, 245, 249, 0.24);

  --matrix-node-glass-start: rgba(56, 189, 248, 0.42);
  --matrix-node-glass-mid: rgba(59, 130, 246, 0.26);
  --matrix-node-glass-end: rgba(70, 130, 180, 0.36);
  --matrix-node-hover-start: rgba(56, 189, 248, 0.58);
  --matrix-node-hover-mid: rgba(16, 185, 129, 0.42);
  --matrix-node-hover-end: rgba(58, 109, 150, 0.52);
  --matrix-node-selected-start: rgba(96, 165, 250, 0.65);
  --matrix-node-selected-mid: rgba(107, 163, 214, 0.48);
  --matrix-node-selected-end: rgba(37, 99, 235, 0.58);

  --matrix-node-stroke: rgba(70, 130, 180, 0.72);
  --matrix-node-hover-stroke: #0284c7;
  --matrix-node-selected-stroke: #2563eb;
  --matrix-node-rim-stroke: rgba(255, 255, 255, 0.55);
  --matrix-node-halo-fill: rgba(56, 189, 248, 0.22);
  --matrix-node-selected-halo: rgba(37, 99, 235, 0.28);

  --matrix-link-stroke: rgba(100, 116, 139, 0.55);
  --matrix-link-arrow: rgba(100, 116, 139, 0.72);
  --matrix-link-active-stroke: #0284c7;
  --matrix-link-active-arrow: #0284c7;

  --matrix-card-bg: rgba(255, 255, 255, 0.84);
  --matrix-card-border: rgba(148, 163, 184, 0.34);
  --matrix-card-shadow: 0 16px 36px -8px rgba(15, 23, 42, 0.16), 0 4px 12px rgba(15, 23, 42, 0.08);
  --matrix-card-title: #0f172a;
  --matrix-card-label: #64748b;
  --matrix-card-value: #0f172a;
  --matrix-card-divider: rgba(148, 163, 184, 0.22);
  --matrix-badge-hl-bg: rgba(16, 185, 129, 0.14);
  --matrix-badge-hl-text: #047857;
  --matrix-dep-blocks-bg: rgba(14, 165, 233, 0.12);
  --matrix-dep-blocks-text: #0369a1;
  --matrix-dep-blocked-bg: rgba(245, 158, 11, 0.14);
  --matrix-dep-blocked-text: #b45309;
}

.actions-matrix-container.is-dark,
body.body--dark .actions-matrix-container {
  --matrix-surface-bg: rgba(15, 23, 42, 0.72);
  --matrix-surface-border: rgba(148, 163, 184, 0.18);
  --matrix-grid-stroke: rgba(148, 163, 184, 0.1);
  --matrix-divider-stroke: rgba(148, 163, 184, 0.22);
  --matrix-axis-stroke: rgba(148, 163, 184, 0.28);
  --matrix-axis-text: #94a3b8;
  --matrix-axis-label: #cbd5e1;

  --matrix-hl-start: rgba(52, 211, 153, 0.16);
  --matrix-hl-end: rgba(59, 130, 246, 0.03);
  --matrix-hl-label: #34d399;
  --matrix-quad-muted: rgba(30, 41, 59, 0.28);

  --matrix-node-glass-start: rgba(56, 189, 248, 0.38);
  --matrix-node-glass-mid: rgba(107, 163, 214, 0.24);
  --matrix-node-glass-end: rgba(16, 185, 129, 0.3);
  --matrix-node-hover-start: rgba(125, 211, 252, 0.56);
  --matrix-node-hover-mid: rgba(52, 211, 153, 0.38);
  --matrix-node-hover-end: rgba(59, 130, 246, 0.48);
  --matrix-node-selected-start: rgba(96, 165, 250, 0.62);
  --matrix-node-selected-mid: rgba(56, 189, 248, 0.45);
  --matrix-node-selected-end: rgba(107, 163, 214, 0.54);

  --matrix-node-stroke: rgba(169, 204, 232, 0.65);
  --matrix-node-hover-stroke: #38bdf8;
  --matrix-node-selected-stroke: #60a5fa;
  --matrix-node-rim-stroke: rgba(255, 255, 255, 0.34);
  --matrix-node-halo-fill: rgba(56, 189, 248, 0.24);
  --matrix-node-selected-halo: rgba(96, 165, 250, 0.32);

  --matrix-link-stroke: rgba(148, 163, 184, 0.48);
  --matrix-link-arrow: rgba(148, 163, 184, 0.7);
  --matrix-link-active-stroke: #38bdf8;
  --matrix-link-active-arrow: #38bdf8;

  --matrix-card-bg: rgba(15, 23, 42, 0.84);
  --matrix-card-border: rgba(148, 163, 184, 0.26);
  --matrix-card-shadow: 0 20px 44px -10px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 255, 255, 0.05);
  --matrix-card-title: #f8fafc;
  --matrix-card-label: #94a3b8;
  --matrix-card-value: #f1f5f9;
  --matrix-card-divider: rgba(148, 163, 184, 0.16);
  --matrix-badge-hl-bg: rgba(16, 185, 129, 0.22);
  --matrix-badge-hl-text: #6ee7b7;
  --matrix-dep-blocks-bg: rgba(56, 189, 248, 0.18);
  --matrix-dep-blocks-text: #7dd3fc;
  --matrix-dep-blocked-bg: rgba(251, 191, 36, 0.18);
  --matrix-dep-blocked-text: #fcd34d;
}

@media (prefers-color-scheme: dark) {
  body:not(.body--light) .actions-matrix-container {
    --matrix-surface-bg: rgba(15, 23, 42, 0.72);
    --matrix-surface-border: rgba(148, 163, 184, 0.18);
    --matrix-grid-stroke: rgba(148, 163, 184, 0.1);
    --matrix-divider-stroke: rgba(148, 163, 184, 0.22);
    --matrix-axis-stroke: rgba(148, 163, 184, 0.28);
    --matrix-axis-text: #94a3b8;
    --matrix-axis-label: #cbd5e1;

    --matrix-hl-start: rgba(52, 211, 153, 0.16);
    --matrix-hl-end: rgba(59, 130, 246, 0.03);
    --matrix-hl-label: #34d399;
    --matrix-quad-muted: rgba(30, 41, 59, 0.28);

    --matrix-node-glass-start: rgba(56, 189, 248, 0.38);
    --matrix-node-glass-mid: rgba(107, 163, 214, 0.24);
    --matrix-node-glass-end: rgba(16, 185, 129, 0.3);
    --matrix-node-hover-start: rgba(125, 211, 252, 0.56);
    --matrix-node-hover-mid: rgba(52, 211, 153, 0.38);
    --matrix-node-hover-end: rgba(59, 130, 246, 0.48);
    --matrix-node-selected-start: rgba(96, 165, 250, 0.62);
    --matrix-node-selected-mid: rgba(56, 189, 248, 0.45);
    --matrix-node-selected-end: rgba(107, 163, 214, 0.54);

    --matrix-node-stroke: rgba(169, 204, 232, 0.65);
    --matrix-node-hover-stroke: #38bdf8;
    --matrix-node-selected-stroke: #60a5fa;
    --matrix-node-rim-stroke: rgba(255, 255, 255, 0.34);
    --matrix-node-halo-fill: rgba(56, 189, 248, 0.24);
    --matrix-node-selected-halo: rgba(96, 165, 250, 0.32);

    --matrix-link-stroke: rgba(148, 163, 184, 0.48);
    --matrix-link-arrow: rgba(148, 163, 184, 0.7);
    --matrix-link-active-stroke: #38bdf8;
    --matrix-link-active-arrow: #38bdf8;

    --matrix-card-bg: rgba(15, 23, 42, 0.84);
    --matrix-card-border: rgba(148, 163, 184, 0.26);
    --matrix-card-shadow: 0 20px 44px -10px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 255, 255, 0.05);
    --matrix-card-title: #f8fafc;
    --matrix-card-label: #94a3b8;
    --matrix-card-value: #f1f5f9;
    --matrix-card-divider: rgba(148, 163, 184, 0.16);
    --matrix-badge-hl-bg: rgba(16, 185, 129, 0.22);
    --matrix-badge-hl-text: #6ee7b7;
    --matrix-dep-blocks-bg: rgba(56, 189, 248, 0.18);
    --matrix-dep-blocks-text: #7dd3fc;
    --matrix-dep-blocked-bg: rgba(251, 191, 36, 0.18);
    --matrix-dep-blocked-text: #fcd34d;
  }
}

.actions-matrix-canvas {
  position: relative;
  max-width: 100%;
  overflow: hidden;
}

/* SVG Gradient Stops */
.hl-quad-stop-start {
  stop-color: var(--matrix-hl-start);
}
.hl-quad-stop-end {
  stop-color: var(--matrix-hl-end);
}
.glass-stop-start {
  stop-color: var(--matrix-node-glass-start);
}
.glass-stop-mid {
  stop-color: var(--matrix-node-glass-mid);
}
.glass-stop-end {
  stop-color: var(--matrix-node-glass-end);
}
.glass-hover-stop-start {
  stop-color: var(--matrix-node-hover-start);
}
.glass-hover-stop-mid {
  stop-color: var(--matrix-node-hover-mid);
}
.glass-hover-stop-end {
  stop-color: var(--matrix-node-hover-end);
}
.glass-selected-stop-start {
  stop-color: var(--matrix-node-selected-start);
}
.glass-selected-stop-mid {
  stop-color: var(--matrix-node-selected-mid);
}
.glass-selected-stop-end {
  stop-color: var(--matrix-node-selected-end);
}

/* Quad-Matrix Background & Grid */
.matrix-surface {
  fill: var(--matrix-surface-bg);
  stroke: var(--matrix-surface-border);
  stroke-width: 1px;
}

.quadrant-strategic-bets,
.quadrant-quick-tasks {
  fill: transparent;
}

.quadrant-low-priority {
  fill: var(--matrix-quad-muted);
}

.matrix-grid line {
  stroke: var(--matrix-grid-stroke);
  stroke-dasharray: 2 4;
  shape-rendering: crispEdges;
}

.quadrant-divider {
  stroke: var(--matrix-divider-stroke);
  stroke-width: 1px;
  stroke-dasharray: 4 4;
}

.quadrant-label-hl {
  fill: var(--matrix-hl-label);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  pointer-events: none;
  opacity: 0.9;
}

.matrix-bg-layer:not(.quad-matrix-enabled) .quadrant-rect,
.matrix-bg-layer:not(.quad-matrix-enabled) .quadrant-divider,
.matrix-bg-layer:not(.quad-matrix-enabled) .quadrant-label-hl,
.matrix-bg-layer:not(.quad-matrix-enabled) .matrix-grid {
  display: none;
}

/* Axes */
.axes-layer .axis path,
.axes-layer .axis line {
  stroke: var(--matrix-axis-stroke);
}

.axes-layer .axis text {
  fill: var(--matrix-axis-text);
  font-size: 11px;
}

.axis-label {
  fill: var(--matrix-axis-label);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.01em;
}

/* Fluid Directed Flowpaths */
.blockingLink {
  stroke: var(--matrix-link-stroke);
  stroke-width: 1.5px;
  fill: none;
  stroke-linecap: round;
  transition: stroke 0.2s ease, stroke-width 0.2s ease, opacity 0.2s ease;
}

.blockingLink.notBlocking {
  stroke-dasharray: 4 4;
  opacity: 0.65;
}

.blockingLink-hit {
  stroke: transparent;
  stroke-width: 12px;
  fill: none;
  cursor: pointer;
}

.flow-arrow-marker path {
  fill: var(--matrix-link-arrow);
}

.flow-arrow-marker-active path {
  fill: var(--matrix-link-active-arrow);
}

.blocking-link-group.is-highlighted .blockingLink {
  stroke: var(--matrix-link-active-stroke);
  stroke-width: 2.25px;
  stroke-dasharray: none;
  filter: url(#nodeAmbientGlow);
  opacity: 1;
}

.blocking-link-group.is-dimmed .blockingLink {
  opacity: 0.16;
}

/* Precision Glassmorphic Nodes */
.action-node {
  cursor: pointer;
  transition: opacity 0.2s ease;
}

.action-node.is-dimmed {
  opacity: 0.3;
}

.bubble-halo {
  fill: var(--matrix-node-halo-fill);
  opacity: 0;
  pointer-events: none;
  transform-box: fill-box;
  transform-origin: center;
  transition: opacity 0.22s ease, transform 0.22s ease;
}

.bubble {
  fill: url(#nodeGlassGradient);
  stroke: var(--matrix-node-stroke);
  stroke-width: 1px;
  outline: none;
  transform-box: fill-box;
  transform-origin: center;
  transition: transform 0.2s cubic-bezier(0.22, 1, 0.36, 1), stroke 0.2s ease, stroke-width 0.2s ease;
}

.bubble-rim {
  fill: none;
  stroke: var(--matrix-node-rim-stroke);
  stroke-width: 0.85px;
  pointer-events: none;
  transform-box: fill-box;
  transform-origin: center;
}

.action-node:hover .bubble,
.action-node.is-hovered .bubble,
.action-node.is-neighbor .bubble,
.bubble:focus-visible {
  fill: url(#nodeGlassHoverGradient);
  stroke: var(--matrix-node-hover-stroke);
  stroke-width: 1.5px;
  transform: scale(1.04);
}

.action-node:hover .bubble-halo,
.action-node.is-hovered .bubble-halo {
  opacity: 0.75;
}

.action-node.selected .bubble,
.bubble.selected {
  fill: url(#nodeGlassSelectedGradient);
  stroke: var(--matrix-node-selected-stroke);
  stroke-width: 1.5px;
  filter: url(#nodeAmbientGlow);
}

.action-node.selected .bubble-halo {
  fill: var(--matrix-node-selected-halo);
  opacity: 0.85;
  animation: ambientBreath 2.4s ease-in-out infinite;
}

@keyframes ambientBreath {
  0%,
  100% {
    transform: scale(0.96);
    opacity: 0.42;
  }
  50% {
    transform: scale(1.08);
    opacity: 0.85;
  }
}

/* Adaptive Frosted-Glass Decision Card */
.actions-matrix-hover-card {
  position: absolute;
  z-index: 20;
  pointer-events: none;
  padding: 12px 14px;
  border-radius: 12px;
  background: var(--matrix-card-bg);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  border: 1px solid var(--matrix-card-border);
  box-shadow: var(--matrix-card-shadow);
  transition: left 0.12s ease-out, top 0.12s ease-out, opacity 0.15s ease;
}

.hover-card-header {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-bottom: 8px;
  margin-bottom: 8px;
  border-bottom: 1px solid var(--matrix-card-divider);
}

.hover-card-title {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.35;
  color: var(--matrix-card-title);
  word-break: break-word;
  overflow-wrap: anywhere;
}

.hover-card-zone-badge {
  align-self: flex-start;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.03em;
  background: var(--matrix-badge-hl-bg);
  color: var(--matrix-badge-hl-text);
}

.hover-card-metrics-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px 12px;
}

.hover-card-metric {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.hover-card-metric-label {
  font-size: 10px;
  font-weight: 500;
  letter-spacing: 0.03em;
  text-transform: uppercase;
  color: var(--matrix-card-label);
}

.hover-card-metric-value {
  font-size: 13px;
  font-weight: 600;
  color: var(--matrix-card-value);
  font-variant-numeric: tabular-nums;
}

.hover-card-deps {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--matrix-card-divider);
}

.hover-card-dep-pill {
  font-size: 11px;
  font-weight: 500;
  padding: 2px 7px;
  border-radius: 6px;
}

.hover-card-dep-blocks {
  background: var(--matrix-dep-blocks-bg);
  color: var(--matrix-dep-blocks-text);
}

.hover-card-dep-blocked-by {
  background: var(--matrix-dep-blocked-bg);
  color: var(--matrix-dep-blocked-text);
}
</style>
