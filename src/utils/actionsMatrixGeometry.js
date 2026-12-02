import { formatNumber } from "@/utils/util-formatNumber";
import { calculateSroiMetrics, formatSroiRatio } from "@/utils/sroi";

function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * Extracts non-negative direct cost from an action record across legacy/new fields.
 *
 * @param {Object} action
 * @returns {number}
 */
export function getDirectCost(action) {
  const val = Number(action?.ownDirectCost ?? action?.totalDirectCost ?? action?.estSpending ?? 0);
  return Number.isFinite(val) && val >= 0 ? val : 0;
}

/**
 * Maps direct cost onto a balanced node radius using cube-root scaling so
 * zero-cost actions stay legible and high-cost outliers remain proportional.
 *
 * @param {number} directCost
 * @param {number} maxDirectCost
 * @param {number} [minR=14]
 * @param {number} [maxR=46]
 * @returns {number}
 */
export function computeNodeRadius(directCost, maxDirectCost, minR = 14, maxR = 46) {
  const safeCost = Number.isFinite(Number(directCost)) && Number(directCost) > 0 ? Number(directCost) : 0;
  const safeMax = Number.isFinite(Number(maxDirectCost)) && Number(maxDirectCost) > 0 ? Number(maxDirectCost) : 1;
  const ratio = Math.min(1, Math.max(0, Math.cbrt(safeCost) / Math.cbrt(safeMax)));
  return round2(minR + ratio * (maxR - minR));
}

/**
 * Computes a smooth, perimeter-trimmed cubic Bézier flowpath between two nodes.
 * Uses perpendicular normal control offsets for fluid directed curves without
 * overlapping node circles or vertical hook artifacts.
 *
 * @param {Object} params
 * @returns {{ d: string, start: [number, number], end: [number, number] }}
 */
export function computeAdaptiveFlowpath({
  sourceX,
  sourceY,
  sourceR = 0,
  targetX,
  targetY,
  targetR = 0,
  clearance = 4
}) {
  const dx = targetX - sourceX;
  const dy = targetY - sourceY;
  const dist = Math.hypot(dx, dy);

  if (!Number.isFinite(dist) || dist <= 0.001) {
    const loopR = Math.max(18, sourceR + 12);
    const sx = round2(sourceX + sourceR + clearance);
    const sy = round2(sourceY);
    const ex = round2(sourceX);
    const ey = round2(sourceY - sourceR - clearance);
    const c1x = round2(sx + loopR);
    const c1y = round2(sy - loopR);
    const c2x = round2(ex + loopR);
    const c2y = round2(ey - loopR);
    return {
      d: `M${sx},${sy} C${c1x},${c1y} ${c2x},${c2y} ${ex},${ey}`,
      start: [sx, sy],
      end: [ex, ey]
    };
  }

  const ux = dx / dist;
  const uy = dy / dist;
  const startOffset = sourceR + clearance;
  const endOffset = targetR + clearance;

  let sx;
  let sy;
  let ex;
  let ey;

  if (dist - startOffset - endOffset >= 4) {
    sx = sourceX + ux * startOffset;
    sy = sourceY + uy * startOffset;
    ex = targetX - ux * endOffset;
    ey = targetY - uy * endOffset;
  } else {
    // Circles overlap or sit within clearance: anchor cleanly across the midpoint gap
    const midX = (sourceX + targetX) / 2;
    const midY = (sourceY + targetY) / 2;
    sx = midX - ux * 2;
    sy = midY - uy * 2;
    ex = midX + ux * 2;
    ey = midY + uy * 2;
  }

  const span = Math.hypot(ex - sx, ey - sy);
  // Perpendicular normal (-uy, ux); keep curve bow gentle and proportional to span
  const nx = -uy;
  const ny = ux;
  const bowSign = dx >= 0 ? 1 : -1;
  const curveOffset = Math.min(54, Math.max(12, span * 0.22)) * bowSign;

  const c1x = sx + (ex - sx) * 0.32 + nx * curveOffset;
  const c1y = sy + (ey - sy) * 0.32 + ny * curveOffset;
  const c2x = sx + (ex - sx) * 0.68 + nx * curveOffset;
  const c2y = sy + (ey - sy) * 0.68 + ny * curveOffset;

  const rsx = round2(sx);
  const rsy = round2(sy);
  const rex = round2(ex);
  const rey = round2(ey);

  return {
    d: `M${rsx},${rsy} C${round2(c1x)},${round2(c1y)} ${round2(c2x)},${round2(c2y)} ${rex},${rey}`,
    start: [rsx, rsy],
    end: [rex, rey]
  };
}

/**
 * Computes the four strategic quadrants for the Actions Comparison Matrix.
 * Top-left (low hours, high leverage) is the High-Leverage Zone.
 *
 * @param {number} width
 * @param {number} height
 * @returns {{ midX: number, midY: number, quadrants: Object }}
 */
export function computeQuadMatrixLayout(width, height) {
  const safeW = Math.max(0, Number(width) || 0);
  const safeH = Math.max(0, Number(height) || 0);
  const midX = round2(safeW / 2);
  const midY = round2(safeH / 2);

  return {
    midX,
    midY,
    quadrants: {
      highLeverage: { x: 0, y: 0, width: midX, height: midY },
      strategicBets: { x: midX, y: 0, width: round2(safeW - midX), height: midY },
      quickTasks: { x: 0, y: midY, width: midX, height: round2(safeH - midY) },
      lowPriority: { x: midX, y: midY, width: round2(safeW - midX), height: round2(safeH - midY) }
    }
  };
}

/**
 * Computes edge-aware, clamped coordinates for the floating frosted decision card.
 *
 * @param {Object} params
 * @returns {{ left: number, top: number, placement: string }}
 */
export function computeFloatingCardPosition({
  anchorX,
  anchorY,
  containerWidth,
  containerHeight,
  cardWidth = 272,
  cardHeight = 176,
  offset = 16,
  padding = 12
}) {
  const safeW = Math.max(cardWidth + padding * 2, Number(containerWidth) || 0);
  const safeH = Math.max(cardHeight + padding * 2, Number(containerHeight) || 0);
  const ax = Number.isFinite(Number(anchorX)) ? Number(anchorX) : safeW / 2;
  const ay = Number.isFinite(Number(anchorY)) ? Number(anchorY) : safeH / 2;

  const maxLeft = Math.max(padding, safeW - cardWidth - padding);
  const maxTop = Math.max(padding, safeH - cardHeight - padding);

  let horiz = "right";
  let rawLeft = ax + offset;
  if (rawLeft + cardWidth > safeW - padding) {
    horiz = "left";
    rawLeft = ax - cardWidth - offset;
  }

  let vert = "bottom";
  let rawTop = ay - Math.min(28, cardHeight * 0.18);
  if (rawTop + cardHeight > safeH - padding) {
    vert = "top";
    rawTop = ay - cardHeight - offset;
  }

  const left = round2(Math.min(maxLeft, Math.max(padding, rawLeft)));
  const top = round2(Math.min(maxTop, Math.max(padding, rawTop)));
  const placement = vert === "top" ? `top-${horiz}` : horiz;

  return { left, top, placement };
}

/**
 * Formats key decision metrics for an action hover card without text clipping.
 *
 * @param {Object} action
 * @param {Object} [options]
 * @returns {Object}
 */
export function extractActionMetrics(
  action = {},
  { currency = "", blocksCount = 0, blockedByCount = 0, isHighLeverage = false } = {}
) {
  const leverageNum = Number(action?.actionLeverage);
  const leverage =
    Number.isFinite(leverageNum) && leverageNum > 0 ? String(formatNumber(leverageNum, 2)) : "-";

  const rawSroi =
    typeof action?.sroiRatio === "number" && Number.isFinite(action.sroiRatio)
      ? action.sroiRatio
      : calculateSroiMetrics(action).sroiRatio;
  const sroiNumeric = typeof rawSroi === "number" && Number.isFinite(rawSroi) ? rawSroi : null;
  const sroi = formatSroiRatio(sroiNumeric);

  const costNum = getDirectCost(action);
  const formattedCost = String(formatNumber(costNum, 2));
  const cleanCurrency = typeof currency === "string" ? currency.trim() : "";
  const directCost = cleanCurrency ? `${cleanCurrency} ${formattedCost}` : formattedCost;

  const hoursNum = Number(action?.estEffortHrs);
  const hours = Number.isFinite(hoursNum) && hoursNum >= 0 ? String(formatNumber(hoursNum, 2)) : "-";

  return {
    id: action?.id || "",
    title: action?.title || "",
    leverage,
    sroi,
    sroiNumeric,
    directCost,
    hours,
    blocksCount: Math.max(0, Number(blocksCount) || 0),
    blockedByCount: Math.max(0, Number(blockedByCount) || 0),
    isHighLeverage: Boolean(isHighLeverage)
  };
}
