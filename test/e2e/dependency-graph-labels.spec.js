import { test, expect } from "@playwright/test";
import {
  attachRuntimeErrorCollector,
  requirePersonaCredentials,
  signInPersona
} from "./helpers/personaHarness.js";
import {
  E2E_MODEL_ID,
  E2E_ORG_ID,
  E2E_ORG_SLUG
} from "../../scripts/e2eSeedPlan.mjs";

const ORG_MODEL_PATH = `/org/${E2E_ORG_SLUG}/model/${E2E_ORG_ID}/${E2E_MODEL_ID}`;

function assertNoTickOffsetChanges(samples) {
  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1];
    const curr = samples[i];
    for (const nodeId of Object.keys(curr.offsets)) {
      if (nodeId in prev.offsets) {
        expect(curr.offsets[nodeId]).toBe(prev.offsets[nodeId]);
        expect(curr.contentTransforms[nodeId]).toBe(prev.contentTransforms[nodeId]);
      }
    }
  }
}

async function collectRenderedLabelMetrics(page) {
  return page.evaluate(() => {
    const svg = document.querySelector("svg#dependencyGraph");
    if (!svg) return { found: false, nodes: [] };
    const rawSvgRect = svg.getBoundingClientRect();
    const svgRect = {
      left: rawSvgRect.left,
      right: rawSvgRect.right,
      top: rawSvgRect.top,
      bottom: rawSvgRect.bottom
    };
    const toolbarEl = document.querySelector(".graph-floating-toolbar");
    const rawToolbarRect = toolbarEl ? toolbarEl.getBoundingClientRect() : null;
    const toolbarRect = rawToolbarRect
      ? {
          left: rawToolbarRect.left,
          right: rawToolbarRect.right,
          top: rawToolbarRect.top,
          bottom: rawToolbarRect.bottom
        }
      : null;

    const circles = Array.from(svg.querySelectorAll("circle.factor-node[data-node-id]"));
    const nodes = circles.map((circle) => {
      const nodeId = circle.getAttribute("data-node-id");
      const group = svg.querySelector(`g.node-label-group[data-node-id="${nodeId}"]`);
      const content = group ? group.querySelector("g.node-label-content") : null;
      const pill = group ? group.querySelector("rect.node-label-pill") : null;
      const text = group ? group.querySelector("text.node-label") : null;
      const leader = group ? group.querySelector("line.node-label-leader") : null;
      const tspans = text ? Array.from(text.querySelectorAll("tspan")) : [];

      const circleRect = circle.getBoundingClientRect();
      const pillRect = pill ? pill.getBoundingClientRect() : null;
      const textRect = text ? text.getBoundingClientRect() : null;
      const pillBBox = pill ? pill.getBBox() : null;
      const textBBox = text ? text.getBBox() : null;
      const leaderStyle = leader ? window.getComputedStyle(leader) : null;

      return {
        nodeId,
        offsetY: group ? Number(group.getAttribute("data-offset-y")) : null,
        hasContent: Boolean(content),
        circleRect: {
          left: circleRect.left,
          right: circleRect.right,
          top: circleRect.top,
          bottom: circleRect.bottom,
          cx: circleRect.left + circleRect.width / 2,
          cy: circleRect.top + circleRect.height / 2
        },
        pillRect: pillRect
          ? {
              left: pillRect.left,
              right: pillRect.right,
              top: pillRect.top,
              bottom: pillRect.bottom,
              cx: pillRect.left + pillRect.width / 2,
              cy: pillRect.top + pillRect.height / 2
            }
          : null,
        textRect: textRect
          ? {
              left: textRect.left,
              right: textRect.right,
              top: textRect.top,
              bottom: textRect.bottom,
              cx: textRect.left + textRect.width / 2,
              cy: textRect.top + textRect.height / 2
            }
          : null,
        pillBBox: pillBBox
          ? {
              x: pillBBox.x,
              y: pillBBox.y,
              width: pillBBox.width,
              height: pillBBox.height,
              cx: pillBBox.x + pillBBox.width / 2,
              cy: pillBBox.y + pillBBox.height / 2
            }
          : null,
        textBBox: textBBox
          ? {
              x: textBBox.x,
              y: textBBox.y,
              width: textBBox.width,
              height: textBBox.height,
              cx: textBBox.x + textBBox.width / 2,
              cy: textBBox.y + textBBox.height / 2
            }
          : null,
        leader: leader
          ? {
              display: leaderStyle ? leaderStyle.display : "",
              opacity: leaderStyle ? Number(leaderStyle.opacity) : 0,
              x1: Number(leader.getAttribute("x1")),
              y1: Number(leader.getAttribute("y1")),
              x2: Number(leader.getAttribute("x2")),
              y2: Number(leader.getAttribute("y2"))
            }
          : null,
        lineCount: tspans.length,
        tspanYs: tspans.map((t) => Number(t.getAttribute("y"))),
        tspanDys: tspans.map((t) => t.getAttribute("dy"))
      };
    });

    return {
      found: true,
      settled: svg.getAttribute("data-settled"),
      tickCount: Number(svg.getAttribute("data-tick-count") || "0"),
      svgRect,
      toolbarRect,
      nodes
    };
  });
}

test.describe("todo647: DependencyGraph Factor Label Alignment & Stability", () => {
  test("centers factor labels within 1px at rest, centers 1-3 lines optically, and keeps offsets invariant across ticks", async ({
    page
  }) => {
    const errorCollector = attachRuntimeErrorCollector(page);
    const viewerCreds = requirePersonaCredentials("viewer");

    await page.addInitScript(() => {
      window.__todo647TickSamples = [];
      let attachedSvg = null;
      let attrObserver = null;

      function recordTickSnapshot(svg) {
        if (!svg || svg.getAttribute("data-settled") === "true") return;
        const tick = Number(svg.getAttribute("data-tick-count") || "0");
        const offsets = {};
        const contentTransforms = {};
        const groups = svg.querySelectorAll("g.node-label-group[data-node-id]");
        for (const group of groups) {
          const id = group.getAttribute("data-node-id");
          const content = group.querySelector("g.node-label-content");
          offsets[id] = group.getAttribute("data-offset-y");
          contentTransforms[id] = content ? content.getAttribute("transform") : null;
        }
        if (Object.keys(offsets).length > 0) {
          window.__todo647TickSamples.push({ tick, offsets, contentTransforms });
        }
      }

      function attachIfReady() {
        const svg = document.querySelector("svg#dependencyGraph");
        if (!svg || svg === attachedSvg) return;
        attachedSvg = svg;
        if (attrObserver) attrObserver.disconnect();
        attrObserver = new MutationObserver(() => {
          recordTickSnapshot(svg);
        });
        attrObserver.observe(svg, {
          attributes: true,
          attributeFilter: ["data-tick-count"]
        });
        recordTickSnapshot(svg);
      }

      const rootObserver = new MutationObserver(() => {
        attachIfReady();
      });
      rootObserver.observe(document, { childList: true, subtree: true });
      window.addEventListener("DOMContentLoaded", attachIfReady);
    });

    await signInPersona(page, expect, viewerCreds);
    await expect(page).not.toHaveURL(/\/auth\b/, { timeout: 15000 });

    await page.goto(ORG_MODEL_PATH, { waitUntil: "load" });
    await page.waitForFunction(
      () => {
        const svg = document.querySelector("svg#dependencyGraph");
        if (!svg) return false;
        return (
          svg.getAttribute("data-settled") === "true" &&
          svg.querySelectorAll("circle.factor-node[data-node-id]").length >= 5
        );
      },
      null,
      { timeout: 25000 }
    );

    // DoD 3: Verify label offsets never changed between consecutive simulation ticks
    const tickSamples = await page.evaluate(() => window.__todo647TickSamples || []);
    expect(tickSamples.length).toBeGreaterThanOrEqual(2);
    assertNoTickOffsetChanges(tickSamples);

    const snapshot = await collectRenderedLabelMetrics(page);
    expect(snapshot.found).toBe(true);
    expect(snapshot.settled).toBe("true");
    expect(snapshot.nodes.length).toBeGreaterThanOrEqual(5);

    const lineCounts = new Set();
    for (const node of snapshot.nodes) {
      expect(node.hasContent).toBe(true);
      expect(node.pillRect).not.toBeNull();
      expect(node.textRect).not.toBeNull();
      expect(node.pillBBox).not.toBeNull();
      expect(node.textBBox).not.toBeNull();

      // DoD 1: At rest, label box center is within 1px of its circle center
      expect(Math.abs(node.pillRect.cx - node.circleRect.cx)).toBeLessThanOrEqual(1.0);
      expect(Math.abs(node.pillRect.cy - node.circleRect.cy)).toBeLessThanOrEqual(1.0);
      expect(Math.abs(node.pillBBox.cx)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(node.pillBBox.cy)).toBeLessThanOrEqual(0.5);

      // DoD 2: Optical centering and shared line-height (14px) across 1, 2, and 3 lines
      lineCounts.add(node.lineCount);
      expect(Math.abs(node.textBBox.cx - node.pillBBox.cx)).toBeLessThanOrEqual(1.0);
      expect(Math.abs(node.textBBox.cy - node.pillBBox.cy)).toBeLessThanOrEqual(1.5);
      expect(Math.abs(node.textRect.cy - node.pillRect.cy)).toBeLessThanOrEqual(1.5);
      expect(node.textBBox.y).toBeGreaterThanOrEqual(node.pillBBox.y - 0.5);
      expect(node.textBBox.y + node.textBBox.height).toBeLessThanOrEqual(
        node.pillBBox.y + node.pillBBox.height + 0.5
      );
      expect(Math.round(node.pillBBox.height)).toBe(node.lineCount * 14 + 8);
      for (const dyAttr of node.tspanDys) {
        expect(dyAttr).toBeNull();
      }
      for (let i = 1; i < node.tspanYs.length; i++) {
        expect(node.tspanYs[i] - node.tspanYs[i - 1]).toBeCloseTo(14, 1);
      }

      // DoD 4: Bounded offset and visible attachment to circle
      expect(Math.abs(node.offsetY)).toBeLessThanOrEqual(12);
      const overlapsCircle =
        node.pillRect.right >= node.circleRect.left &&
        node.pillRect.left <= node.circleRect.right &&
        node.pillRect.bottom >= node.circleRect.top &&
        node.pillRect.top <= node.circleRect.bottom;
      expect(overlapsCircle).toBe(true);
      if (Math.abs(node.offsetY) <= 0.5) {
        expect(node.leader.display).toBe("none");
      } else {
        expect(node.leader.opacity).toBe(1);
        expect(node.leader.x1).toBe(0);
        expect(node.leader.y1).toBe(0);
        expect(node.leader.x2).toBe(0);
        expect(node.leader.y2).toBeCloseTo(node.offsetY, 1);
      }
    }

    expect(lineCounts.has(1)).toBe(true);
    expect(lineCounts.has(2)).toBe(true);
    expect(lineCounts.has(3)).toBe(true);

    // Drag a visible, unobstructed factor circle to re-heat the simulation and verify stability
    const isDraggableTarget = (node) => {
      const r = node.circleRect;
      const svgBox = snapshot.svgRect;
      const insideSvg =
        r.left >= svgBox.left + 20 &&
        r.right <= svgBox.right - 20 &&
        r.top >= svgBox.top + 20 &&
        r.bottom <= svgBox.bottom - 20;
      if (!insideSvg) return false;
      const tb = snapshot.toolbarRect;
      if (!tb) return true;
      return r.right < tb.left || r.left > tb.right || r.bottom < tb.top || r.top > tb.bottom;
    };
    const preferredDragOrder = [
      snapshot.nodes.find((n) => n.nodeId === "node_long"),
      snapshot.nodes.find((n) => n.nodeId === "node_1"),
      ...snapshot.nodes
    ].filter(Boolean);
    const dragTarget = preferredDragOrder.find(isDraggableTarget) || snapshot.nodes[0];
    const dragCircleBox = dragTarget.circleRect;
    const tickCountBeforeDrag = snapshot.tickCount;

    await page.evaluate(() => {
      window.__todo647TickSamples = [];
    });
    await page.mouse.move(dragCircleBox.cx, dragCircleBox.cy);
    await page.mouse.down();
    await page.mouse.move(dragCircleBox.cx + 60, dragCircleBox.cy + 40, { steps: 6 });
    await page.mouse.up();

    await page.waitForFunction(
      (minTickCount) => {
        const svg = document.querySelector("svg#dependencyGraph");
        if (!svg) return false;
        return (
          svg.getAttribute("data-settled") === "true" &&
          Number(svg.getAttribute("data-tick-count") || "0") > minTickCount &&
          svg.querySelectorAll("circle.factor-node[data-node-id]").length >= 5
        );
      },
      tickCountBeforeDrag,
      { timeout: 25000 }
    );

    const dragTickSamples = await page.evaluate(() => window.__todo647TickSamples || []);
    expect(dragTickSamples.length).toBeGreaterThanOrEqual(2);
    assertNoTickOffsetChanges(dragTickSamples);

    const afterDrag = await collectRenderedLabelMetrics(page);
    expect(afterDrag.settled).toBe("true");
    for (const node of afterDrag.nodes) {
      expect(Math.abs(node.offsetY)).toBeLessThanOrEqual(12);
      const overlapsCircle =
        node.pillRect.right >= node.circleRect.left &&
        node.pillRect.left <= node.circleRect.right &&
        node.pillRect.bottom >= node.circleRect.top &&
        node.pillRect.top <= node.circleRect.bottom;
      expect(overlapsCircle).toBe(true);
      if (Math.abs(node.offsetY) <= 0.5) {
        expect(Math.abs(node.pillRect.cx - node.circleRect.cx)).toBeLessThanOrEqual(1.0);
        expect(Math.abs(node.pillRect.cy - node.circleRect.cy)).toBeLessThanOrEqual(1.0);
      }
    }

    expect(errorCollector.getErrors()).toEqual([]);
  });
});
