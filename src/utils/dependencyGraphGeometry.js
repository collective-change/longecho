/**
 * Pure geometry, role classification, typography wrapping, and overlap-resolution
 * helpers for DependencyGraph.vue. Kept free of DOM dependencies for fast unit testing.
 */

export const ROLE_BADGE_ICON_PATHS = {
  input: "M-3.5,0 L2.5,0 M0,-2.5 L2.5,0 L0,2.5",
  stock: "M-3.5,-2.2 H3.5 V2.2 H-3.5 Z M-3.5,0 H3.5",
  output: "M-2.5,2.5 L2.5,-2.5 M-1,-2.5 H2.5 V1",
  role: "M0,-3.8 L1.1,-1.1 L3.8,0 L1.1,1.1 L0,3.8 L-1.1,1.1 L-3.8,0 L-1.1,-1.1 Z",
  group: "M-3,-3 H-0.6 V-0.6 H-3 Z M0.6,-3 H3 V-0.6 H0.6 Z M-3,0.6 H-0.6 V3 H-3 Z M0.6,0.6 H3 V3 H0.6 Z",
  unlinked: "M-2.8,0 H2.8"
};

export const LABEL_FONT_SIZE_PX = 11;
export const LABEL_LINE_HEIGHT_PX = 14;
export const LABEL_PILL_PADDING_Y_PX = 8;
export const LABEL_OVERLAP_MAX_OFFSET_PX = 12;

/**
 * Computes symmetric vertical line center offsets (px) relative to y=0 for
 * optically centered multi-line SVG labels with dominant-baseline="central".
 *
 * @param {number} lineCount
 * @param {number} [lineHeight=LABEL_LINE_HEIGHT_PX]
 * @returns {number[]}
 */
export function computeLabelLineOffsets(lineCount, lineHeight = LABEL_LINE_HEIGHT_PX) {
  const count = Math.max(1, Math.floor(Number(lineCount) || 1));
  const lh =
    Number.isFinite(Number(lineHeight)) && Number(lineHeight) > 0
      ? Number(lineHeight)
      : LABEL_LINE_HEIGHT_PX;
  const offsets = [];
  for (let idx = 0; idx < count; idx++) {
    offsets.push(round2((idx - (count - 1) / 2) * lh));
  }
  return offsets;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * Classifies a factor node into its visual role metadata for node fill,
 * stroke, and role-coded micro-badge rendering.
 *
 * @param {Object|null|undefined} node
 * @param {Object} [roleNodes={}] Map of roleKey -> nodeId from currentModel.roleNodes
 * @returns {{
 *   key: string,
 *   badgeCode: string,
 *   labelKey: string,
 *   cssClass: string,
 *   gradientId: string,
 *   iconPath: string,
 *   roleName: string|null
 * }}
 */
export function resolveNodeRole(node, roleNodes = {}) {
  if (!node || typeof node !== "object") {
    return {
      key: "unlinked",
      badgeCode: "—",
      labelKey: "graphRoleUnlinked",
      cssClass: "role-unlinked",
      gradientId: "nodeGradUnlinked",
      iconPath: ROLE_BADGE_ICON_PATHS.unlinked,
      roleName: null
    };
  }

  if (node.isNodeGroup || node.class === "group") {
    return {
      key: "group",
      badgeCode: "GRP",
      labelKey: "graphRoleGroup",
      cssClass: "role-group",
      gradientId: "nodeGradGroup",
      iconPath: ROLE_BADGE_ICON_PATHS.group,
      roleName: null
    };
  }

  let matchedRoleName = null;
  if (roleNodes && typeof roleNodes === "object" && node.id != null) {
    for (const [roleKey, roleNodeId] of Object.entries(roleNodes)) {
      if (roleNodeId && roleNodeId === node.id) {
        matchedRoleName = roleKey;
        break;
      }
    }
  }

  if (node.isRole === true || node.class === "role" || matchedRoleName !== null) {
    return {
      key: "role",
      badgeCode: "ROLE",
      labelKey: "graphRoleKey",
      cssClass: "role-key",
      gradientId: "nodeGradRole",
      iconPath: ROLE_BADGE_ICON_PATHS.role,
      roleName: matchedRoleName
    };
  }

  if (node.class === "input") {
    return {
      key: "input",
      badgeCode: "IN",
      labelKey: "graphRoleInput",
      cssClass: "role-input",
      gradientId: "nodeGradInput",
      iconPath: ROLE_BADGE_ICON_PATHS.input,
      roleName: null
    };
  }

  if (node.class === "state") {
    return {
      key: "stock",
      badgeCode: "STK",
      labelKey: "graphRoleStock",
      cssClass: "role-stock",
      gradientId: "nodeGradStock",
      iconPath: ROLE_BADGE_ICON_PATHS.stock,
      roleName: null
    };
  }

  if (node.class === "output") {
    return {
      key: "output",
      badgeCode: "OUT",
      labelKey: "graphRoleOutput",
      cssClass: "role-output",
      gradientId: "nodeGradOutput",
      iconPath: ROLE_BADGE_ICON_PATHS.output,
      roleName: null
    };
  }

  return {
    key: "unlinked",
    badgeCode: "—",
    labelKey: "graphRoleUnlinked",
    cssClass: "role-unlinked",
    gradientId: "nodeGradUnlinked",
    iconPath: ROLE_BADGE_ICON_PATHS.unlinked,
    roleName: null
  };
}

/**
 * Computes a smooth quadratic Bezier SVG path between source and target factor nodes,
 * respecting perimeter clearance for arrowheads, reciprocal link separation, and self-loops.
 *
 * @param {Object} link
 * @param {number} [nodeRadius=30]
 * @param {number} [targetOffset=6]
 * @returns {string}
 */
export function computeCurvedLinkPath(link, nodeRadius = 30, targetOffset = 6) {
  if (!link || !link.source || !link.target) return "";
  const sx0 = Number(link.source.x);
  const sy0 = Number(link.source.y);
  const tx0 = Number(link.target.x);
  const ty0 = Number(link.target.y);
  if (!Number.isFinite(sx0) || !Number.isFinite(sy0) || !Number.isFinite(tx0) || !Number.isFinite(ty0)) {
    return "";
  }

  const r = Number.isFinite(Number(nodeRadius)) && Number(nodeRadius) > 0 ? Number(nodeRadius) : 30;
  const tOff = Number.isFinite(Number(targetOffset)) ? Number(targetOffset) : 6;

  const dx = tx0 - sx0;
  const dy = ty0 - sy0;
  const dist = Math.hypot(dx, dy);

  const isSelfLoop =
    link.source === link.target ||
    (link.source.id != null && link.target.id != null && link.source.id === link.target.id) ||
    dist < 1e-3;

  if (isSelfLoop) {
    const startAngle = -Math.PI * 0.42;
    const endAngle = -Math.PI * 0.08;
    const sx = round2(sx0 + Math.cos(startAngle) * (r + 1));
    const sy = round2(sy0 + Math.sin(startAngle) * (r + 1));
    const ex = round2(sx0 + Math.cos(endAngle) * (r + tOff));
    const ey = round2(sy0 + Math.sin(endAngle) * (r + tOff));
    const c1x = round2(sx0 + r * 0.65);
    const c1y = round2(sy0 - r * 2.15);
    const c2x = round2(sx0 + r * 2.15);
    const c2y = round2(sy0 - r * 0.65);
    return `M${sx},${sy} C${c1x},${c1y} ${c2x},${c2y} ${ex},${ey}`;
  }

  if (dist <= r * 2 + tOff) {
    const ux = dx / dist;
    const uy = dy / dist;
    const nx = -uy;
    const ny = ux;
    const midX = (sx0 + tx0) / 2;
    const midY = (sy0 + ty0) / 2;
    const halfSpan = Math.max(2, dist * 0.15);
    const bow = link.hasReciprocal === true ? 10 : 5;
    const sx = round2(midX - ux * halfSpan);
    const sy = round2(midY - uy * halfSpan);
    const tx = round2(midX + ux * halfSpan);
    const ty = round2(midY + uy * halfSpan);
    const cx = round2(midX + nx * bow);
    const cy = round2(midY + ny * bow);
    return `M${sx},${sy} Q${cx},${cy} ${tx},${ty}`;
  }

  const nx = -dy / dist;
  const ny = dx / dist;
  const curvature =
    link.hasReciprocal === true
      ? clamp(dist * 0.24, 22, 52)
      : clamp(dist * 0.12, 10, 32);

  const cx = (sx0 + tx0) / 2 + nx * curvature;
  const cy = (sy0 + ty0) / 2 + ny * curvature;

  const aStart = Math.atan2(cy - sy0, cx - sx0);
  const aEnd = Math.atan2(ty0 - cy, tx0 - cx);

  const sx = round2(sx0 + Math.cos(aStart) * (r + 1));
  const sy = round2(sy0 + Math.sin(aStart) * (r + 1));
  const tx = round2(tx0 - Math.cos(aEnd) * (r + tOff));
  const ty = round2(ty0 - Math.sin(aEnd) * (r + tOff));

  return `M${sx},${sy} Q${round2(cx)},${round2(cy)} ${tx},${ty}`;
}

/**
 * Builds the canonical display string for a factor node, preserving status suffixes.
 *
 * @param {Object|null|undefined} node
 * @returns {string}
 */
export function buildNodeDisplayLabel(node) {
  if (!node || typeof node !== "object") return "";
  const baseName = node.name != null ? String(node.name) : "";
  return baseName.concat(
    node.isSelfBlocking ? " (self-blocking)" : "",
    node.isNew ? " (new)" : "",
    node.symbolFormula ? "" : " (no formula)"
  );
}

const CJK_FULLWIDTH_RE = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;

/**
 * Estimates rendered width (px) at 11px modern sans-serif for Latin and CJK text.
 *
 * @param {string} str
 * @returns {number}
 */
export function estimateTextWidth(str) {
  if (!str) return 0;
  let width = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (CJK_FULLWIDTH_RE.test(ch)) {
      width += 10.5;
    } else if (ch === " ") {
      width += 3.2;
    } else if (/[A-ZMW@]/.test(ch)) {
      width += 7.2;
    } else if (/[ilIjt1.,:;|!'()]/.test(ch)) {
      width += 3.8;
    } else {
      width += 6.2;
    }
  }
  return round2(width);
}

function splitLongToken(token, maxWidthPx) {
  const parts = [];
  let current = "";
  for (let i = 0; i < token.length; i++) {
    const candidate = current + token[i];
    if (current && estimateTextWidth(candidate) > maxWidthPx) {
      parts.push(current);
      current = token[i];
    } else {
      current = candidate;
    }
  }
  if (current) parts.push(current);
  return parts;
}

function truncateLineWithEllipsis(line, maxWidthPx) {
  const ellipsis = "…";
  const ellipsisWidth = estimateTextWidth(ellipsis);
  let trimmed = line;
  while (trimmed.length > 1 && estimateTextWidth(trimmed) + ellipsisWidth > maxWidthPx) {
    trimmed = trimmed.slice(0, -1).trimEnd();
  }
  return trimmed + ellipsis;
}

/**
 * Wraps a factor label cleanly into bounded lines and computes background pill dimensions.
 *
 * @param {string} text
 * @param {number} [maxWidthPx=88]
 * @param {number} [maxLines=3]
 * @returns {{ lines: string[], maxLineWidth: number, pillWidth: number, pillHeight: number, lineHeight: number, lineOffsets: number[] }}
 */
export function wrapLabelLines(text, maxWidthPx = 88, maxLines = 3) {
  const lineHeight = LABEL_LINE_HEIGHT_PX;
  const cleanText = String(text || "").trim().replace(/\s+/g, " ");
  if (!cleanText) {
    return {
      lines: [""],
      maxLineWidth: 0,
      pillWidth: 44,
      pillHeight: Math.round(lineHeight + LABEL_PILL_PADDING_Y_PX),
      lineHeight,
      lineOffsets: computeLabelLineOffsets(1, lineHeight)
    };
  }

  const rawTokens = cleanText.split(" ");
  const tokens = [];
  for (const token of rawTokens) {
    if (estimateTextWidth(token) > maxWidthPx) {
      tokens.push(...splitLongToken(token, maxWidthPx));
    } else {
      tokens.push(token);
    }
  }

  const lines = [];
  let currentLine = "";
  let truncated = false;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const candidate = currentLine ? `${currentLine} ${token}` : token;
    if (currentLine && estimateTextWidth(candidate) > maxWidthPx) {
      lines.push(currentLine);
      currentLine = token;
      if (lines.length === maxLines) {
        truncated = true;
        break;
      }
    } else {
      currentLine = candidate;
    }
  }

  if (lines.length < maxLines && currentLine) {
    lines.push(currentLine);
  } else if (lines.length >= maxLines && (truncated || currentLine)) {
    const lastIdx = maxLines - 1;
    lines[lastIdx] = truncateLineWithEllipsis(lines[lastIdx], maxWidthPx);
  }

  const maxLineWidth = round2(
    lines.reduce((maxW, line) => Math.max(maxW, estimateTextWidth(line)), 0)
  );
  const pillWidth = Math.round(Math.min(maxWidthPx + 20, Math.max(44, maxLineWidth + 16)));
  const pillHeight = Math.round(lines.length * lineHeight + LABEL_PILL_PADDING_Y_PX);

  return {
    lines,
    maxLineWidth,
    pillWidth,
    pillHeight,
    lineHeight,
    lineOffsets: computeLabelLineOffsets(lines.length, lineHeight)
  };
}

/**
 * Runs a deterministic 2-pass vertical separation on colliding label pill bounding boxes
 * so adjacent factor labels remain legible without moving the factor circles themselves.
 *
 * @param {Array<Object>} nodes
 * @param {Object} labelMetricsById
 * @param {Object} [options={}]
 * @returns {Object<string, number>} Map of nodeId -> vertical offset (px)
 */
export function resolveLabelOverlaps(nodes = [], labelMetricsById = {}, options = {}) {
  const padX = Number.isFinite(Number(options.padX)) ? Number(options.padX) : 4;
  const padY = Number.isFinite(Number(options.padY)) ? Number(options.padY) : 4;
  const maxOffset = Number.isFinite(Number(options.maxOffset))
    ? Number(options.maxOffset)
    : LABEL_OVERLAP_MAX_OFFSET_PX;

  const offsets = {};
  const positioned = [];

  for (const node of nodes) {
    if (!node || node.id == null) continue;
    offsets[node.id] = 0;
    const x = Number(node.x);
    const y = Number(node.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const metric = labelMetricsById[node.id] || { pillWidth: 64, pillHeight: 22 };
    positioned.push({
      id: node.id,
      x,
      y,
      w: Number(metric.pillWidth) || 64,
      h: Number(metric.pillHeight) || 22
    });
  }

  positioned.sort((a, b) => {
    if (a.y !== b.y) return a.y - b.y;
    if (a.x !== b.x) return a.x - b.x;
    return String(a.id).localeCompare(String(b.id));
  });

  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < positioned.length; i++) {
      for (let j = i + 1; j < positioned.length; j++) {
        const a = positioned[i];
        const b = positioned[j];
        const xLimit = (a.w + b.w) / 2 + padX;
        if (Math.abs(a.x - b.x) >= xLimit) continue;

        const ay = a.y + offsets[a.id];
        const by = b.y + offsets[b.id];
        const yLimit = (a.h + b.h) / 2 + padY;
        const yGap = Math.abs(ay - by);

        if (yGap < yLimit) {
          const push = (yLimit - yGap) / 2 + 0.5;
          const dir = ay <= by ? 1 : -1;
          offsets[a.id] = clamp(round2(offsets[a.id] - dir * push), -maxOffset, maxOffset);
          offsets[b.id] = clamp(round2(offsets[b.id] + dir * push), -maxOffset, maxOffset);
        }
      }
    }
  }

  return offsets;
}
