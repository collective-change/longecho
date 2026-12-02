// Interactive AI Tension Coach client helpers:
// 1. Calls `refineTension` and `proposeTensionActions` (and `draftAction` with tensionContext)
// 2. Provides deterministic offline / no-provider heuristic fallbacks linked to causal factor graph nodes
// 3. Compiles confirmed candidate proposals into simulation-ready mipa action objects

import { httpsCallable } from "firebase/functions";
import { firebaseFunctions } from "@/boot/firebase";
import { withIdempotencyKey } from "@/utils/idempotencyKey";
import { logger } from "@/utils/logger";
import {
  heuristicDraftAction,
  compileActionFromProposal
} from "@/utils/util-aiActionDraft";

const ROLE_ONLY_SYMBOLS = new Set([
  "oneTimeEffort",
  "oneTimeSpending",
  "averageEffortCostPerHour"
]);

const DOMAIN_KEYWORD_GROUPS = [
  ["太陽能", "發電", "電費", "電力", "能源", "solar", "electric", "power", "energy", "kwh"],
  ["志工", "人力", "工時", "招募", "培訓", "留存", "疲勞", "volunteer", "staff", "labor", "recruit", "training", "retention", "fatigue", "burnout", "capacity"],
  ["餐食", "剩食", "蔬食", "食物", "餐", "food", "meal", "waste", "nutrition", "diet"],
  ["碳", "碳排", "減碳", "環保", "回收", "carbon", "emission", "green", "recycle", "footprint"],
  ["成本", "支出", "費用", "採購", "營運", "cost", "spending", "expense", "operation", "budget"],
  ["收入", "募款", "效益", "捐款", "營收", "信任", "benefit", "income", "donation", "revenue", "grant", "trust", "demand"]
];

function isChineseText(text = "") {
  return /[\u4e00-\u9fff]/.test(text);
}

/**
 * Calls the `refineTension` Cloud Function with an atomic idempotency key.
 */
export async function requestTensionRefinement({ orgId, modelId, rawTension }) {
  logger.info("Requesting tension refinement", { action: "refineTension", orgId, modelId });
  const call = httpsCallable(firebaseFunctions, "refineTension", { timeout: 190000 });
  const result = await call(withIdempotencyKey({ orgId, modelId, rawTension }));
  return result.data;
}

/**
 * Calls the `proposeTensionActions` Cloud Function with an atomic idempotency key.
 */
export async function requestTensionActionCandidates({
  orgId,
  modelId,
  whatIs,
  whatCouldBe,
  coreTension,
  targetLeverageSymbols
}) {
  logger.info("Requesting tension action candidates", {
    action: "proposeTensionActions",
    orgId,
    modelId
  });
  const call = httpsCallable(firebaseFunctions, "proposeTensionActions", { timeout: 310000 });
  const result = await call(
    withIdempotencyKey({
      orgId,
      modelId,
      whatIs,
      whatCouldBe,
      coreTension,
      targetLeverageSymbols
    })
  );
  return result.data;
}

/**
 * Calls `draftAction` enriched with an optional confirmed tension context.
 */
export async function requestDraftActionFromTension({ orgId, modelId, ideaText, tensionContext }) {
  const call = httpsCallable(firebaseFunctions, "draftAction", { timeout: 310000 });
  const result = await call({ orgId, modelId, ideaText, tensionContext });
  return result.data;
}

function getFormulaText(node) {
  return String(node?.symbolFormula ?? node?.formula ?? node?.sysFormula ?? "").trim();
}

function tokenizeWords(text) {
  return String(text || "")
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/)
    .filter((w) => w.length >= 2);
}

/**
 * Ranks non-accounting model factors by keyword overlap and causal graph centrality
 * (incoming influencers + outgoing dependents + stock delay bonus).
 */
export function findRelevantLeverageFactors(rawText = "", nodes = []) {
  const available = (Array.isArray(nodes) ? nodes : []).filter(
    (n) => n && n.symbol && !ROLE_ONLY_SYMBOLS.has(n.symbol)
  );
  if (!available.length) return [];

  const textLower = String(rawText || "").toLowerCase();
  const textTokens = tokenizeWords(rawText);
  const chinese = isChineseText(rawText);

  // Build outgoing dependency count for graph centrality
  const outgoingCount = new Map();
  for (const n of available) outgoingCount.set(n.id, 0);
  for (const n of available) {
    const influencers = Array.isArray(n.influencers) ? n.influencers : [];
    for (const infId of influencers) {
      if (outgoingCount.has(infId)) {
        outgoingCount.set(infId, outgoingCount.get(infId) + 1);
      }
    }
  }

  const scored = available.map((node, index) => {
    const nameLower = String(node.name || "").toLowerCase();
    const symbolLower = String(node.symbol || "").toLowerCase();
    const formula = getFormulaText(node);
    const inCount = Array.isArray(node.influencers) ? node.influencers.length : 0;
    const outCount = outgoingCount.get(node.id) || 0;
    const isStock = /delay\s*\(/.test(formula);

    let score = outCount * 2 + inCount + (isStock ? 2 : 0);

    // Direct token match
    for (const tok of textTokens) {
      if (nameLower.includes(tok) || symbolLower.includes(tok)) {
        score += 6;
      }
    }

    // Domain keyword cluster overlap
    for (const group of DOMAIN_KEYWORD_GROUPS) {
      const textHit = group.some((kw) => textLower.includes(kw));
      const nodeHit = group.some((kw) => nameLower.includes(kw) || symbolLower.includes(kw));
      if (textHit && nodeHit) {
        score += 8;
      }
    }

    return { node, score, inCount, outCount, isStock, index };
  });

  scored.sort((a, b) => b.score - a.score || a.index - b.index);

  return scored.slice(0, 3).map(({ node, inCount, outCount, isStock }) => {
    let roleInTension;
    if (isStock) {
      roleInTension = chinese ? "累積存量與延遲瓶頸" : "Accumulating stock / delay bottleneck";
    } else if (outCount >= 2) {
      roleInTension = chinese ? "上游因果驅動槓桿" : "Upstream causal driver";
    } else if (inCount >= 2) {
      roleInTension = chinese ? "關鍵匯聚結果指標" : "Converging outcome factor";
    } else {
      roleInTension = chinese ? "直接相關模型因素" : "Directly linked model factor";
    }

    const leverageRationale = chinese
      ? `調整「${node.name || node.symbol}」會沿因果關係影響後續指標（關聯度：${inCount} 項輸入 / ${outCount} 項輸出）。`
      : `Shifting "${node.name || node.symbol}" propagates through the causal graph (${inCount} inputs, ${outCount} downstream dependents).`;

    return {
      nodeId: node.id,
      factorSymbol: node.symbol,
      factorName: node.name || node.symbol,
      roleInTension,
      leverageRationale
    };
  });
}

function splitComparativeTension(text) {
  const cleaned = String(text || "").trim();
  if (!cleaned) return null;

  const patterns = [
    /^(.{4,}?)[,\s]+(?:but|however|yet|while|instead of)\s+(.{4,})$/i,
    /^(.{3,}?)[，,\s]*(?:但是|但|然而|卻|不過|希望能夠|希望能|想要)\s*(.{3,})$/
  ];
  for (const re of patterns) {
    const match = cleaned.match(re);
    if (match) {
      return {
        current: match[1].replace(/[，,。.;；]+$/, "").trim(),
        desired: match[2].replace(/[，,。.;；]+$/, "").trim()
      };
    }
  }
  return null;
}

/**
 * Offline / fallback tension refinement deconstructing raw input into
 * What Is vs What Could Be, a Core Tension statement, and causal leverage factors.
 */
export function heuristicRefineTension(rawTension = "", nodes = [], org = {}) {
  const text = String(rawTension || "").trim();
  const chinese = isChineseText(text);
  const orgGoal = String(org?.goal || "").trim();
  const split = splitComparativeTension(text);

  let whatIs;
  let whatCouldBe;
  let coreTension;

  if (!text) {
    whatIs = chinese
      ? "目前組織在關鍵營運資源與服務量能之間存在限制。"
      : "Current operations face resource or capacity constraints relative to demand.";
    whatCouldBe = chinese
      ? "建立穩定且可持續的運作結構，在有限資源下放大正向效益。"
      : "A sustainable operating structure that reliably delivers higher mission impact within capacity.";
    coreTension = chinese
      ? "現有資源限制與預期達成的長遠目標之間存在落差。"
      : "There is a structural gap between current operating constraints and desired long-term outcomes.";
  } else if (split) {
    whatIs = split.current;
    whatCouldBe = split.desired;
    coreTension = chinese
      ? `如何在「${split.current}」的現實條件下，實現「${split.desired}」的目標？`
      : `How might we move from "${split.current}" toward "${split.desired}"?`;
  } else {
    whatIs = text;
    whatCouldBe = orgGoal
      ? chinese
        ? `解除上述限制，穩定推進組織目標：「${orgGoal}」。`
        : `Resolve this constraint so the organization reliably advances its goal: ${orgGoal}.`
      : chinese
        ? "從根本原因改善運作瓶頸，創造可持續的正向成效與成本平衡。"
        : "Address the root constraint so performance and sustainability improve together.";
    coreTension = chinese
      ? `現況為「${text.slice(0, 60)}${text.length > 60 ? "…" : ""}」，與組織期望的長期韌性及效益之間存在張力。`
      : `Current reality ("${text.slice(0, 80)}${text.length > 80 ? "..." : ""}") creates friction against desired sustainable outcomes.`;
  }

  const suggestedLeveragePoints = findRelevantLeverageFactors(text, nodes);
  const coachingNote = chinese
    ? suggestedLeveragePoints.length
      ? `已從因果模型中辨識出 ${suggestedLeveragePoints.length} 個相關槓桿因素，建議先確認「現況」與「願景」是否精準再生成行動方案。`
      : "請先確認「現況」與「願景」是否精準呈現核心落差，再進一步展開具體行動方案。"
    : suggestedLeveragePoints.length
      ? `Identified ${suggestedLeveragePoints.length} candidate leverage factors in your causal model. Confirm or refine the framing below before generating action proposals.`
      : "Confirm or refine What Is and What Could Be below before generating action candidates.";

  return {
    whatIs,
    whatCouldBe,
    coreTension,
    coachingNote,
    suggestedLeveragePoints
  };
}

function buildImpactForFactor(factor, preferCostReduction, chinese, durationType, durationNumber) {
  const symbolLower = String(factor.symbol || "").toLowerCase();
  const nameLower = String(factor.name || "").toLowerCase();
  const isCostOrHarm =
    preferCostReduction ||
    /cost|spend|expense|fatigue|churn|burn|emission|carbon|backlog|電費|成本|支出|碳|流失|疲勞/.test(
      `${symbolLower} ${nameLower}`
    );

  return {
    nodeId: factor.id,
    factorSymbol: factor.symbol,
    factorName: factor.name || factor.symbol,
    operation: isCostOrHarm ? "-" : "+",
    operand: isCostOrHarm ? "1500" : "100",
    durationType,
    durationNumber,
    durationUnit: durationType === "forever" ? null : "months",
    thenText: chinese
      ? `${isCostOrHarm ? "降低" : "提升"}「${factor.name || factor.symbol}」以緩解核心張力`
      : `${isCostOrHarm ? "Reduces" : "Strengthens"} ${factor.name || factor.symbol} to relieve the core tension`,
    source: chinese ? "依據因果圖槓桿位置與基準規模推估" : "Estimated from causal graph leverage structure"
  };
}

/**
 * Offline / fallback generator returning 2–3 distinct candidate initiatives
 * linked to causal graph leverage points and ready for simulation.
 */
export function heuristicProposeTensionActions(confirmedTension = {}, nodes = [], org = {}) {
  const core = String(confirmedTension.coreTension || "").trim();
  const whatIs = String(confirmedTension.whatIs || "").trim();
  const whatCouldBe = String(confirmedTension.whatCouldBe || "").trim();
  const combined = `${whatIs} ${whatCouldBe} ${core}`;
  const chinese = isChineseText(combined);
  const currency = org?.currency || "USD";
  const isTwd = currency === "TWD";

  const available = (Array.isArray(nodes) ? nodes : []).filter(
    (n) => n && n.symbol && !ROLE_ONLY_SYMBOLS.has(n.symbol)
  );
  const bySymbol = new Map(available.map((n) => [n.symbol, n]));

  const prioritizedSymbols = Array.isArray(confirmedTension.targetLeverageSymbols)
    ? confirmedTension.targetLeverageSymbols.filter((s) => bySymbol.has(s))
    : [];

  const relevant = findRelevantLeverageFactors(combined, available);
  const orderedNodes = [];
  for (const sym of prioritizedSymbols) {
    const node = bySymbol.get(sym);
    if (node && !orderedNodes.some((n) => n.symbol === node.symbol)) orderedNodes.push(node);
  }
  for (const item of relevant) {
    const node = bySymbol.get(item.factorSymbol);
    if (node && !orderedNodes.some((n) => n.symbol === node.symbol)) orderedNodes.push(node);
  }
  for (const node of available) {
    if (!orderedNodes.some((n) => n.symbol === node.symbol)) orderedNodes.push(node);
    if (orderedNodes.length >= 3) break;
  }

  const baseDraft = heuristicDraftAction(core || whatCouldBe || whatIs, available, org);
  const primary = orderedNodes[0] || null;
  const secondary = orderedNodes[1] || primary;
  const tertiary = orderedNodes[2] || secondary || primary;

  const candidates = [
    {
      id: "quick-operational-lever",
      leveragePointSummary: primary
        ? chinese
          ? `短期優先改善「${primary.name || primary.symbol}」，快速止血並降低立即壓力`
          : `Target "${primary.name || primary.symbol}" directly for fast operational relief`
        : chinese
          ? "快速流程調整以減輕即時運作壓力"
          : "Targeted workflow adjustment for immediate pressure relief",
      targetFactorSymbols: primary ? [primary.symbol] : [],
      causalPath: primary
        ? chinese
          ? `流程改善 → ${primary.name || primary.symbol} 優化 → 緩解當前張力`
          : `Focused intervention -> ${primary.name || primary.symbol} shifts -> Immediate relief`
        : chinese
          ? "精準流程優化 → 降低執行阻力 → 推進預期狀態"
          : "Streamlined execution -> Reduced friction -> Progress toward desired state",
      proposal: {
        ...baseDraft,
        title: chinese
          ? `快速止血方案：優化${primary ? `「${primary.name || primary.symbol}」` : "關鍵流程"}`
          : `Quick Relief: Optimize ${primary ? primary.name || primary.symbol : "Core Workflow"}`,
        summary: chinese
          ? `針對張力「${core.slice(0, 50)}」進行低投入試點調整，於短期內改善關鍵指標。`
          : `Low-cost pilot addressing "${core.slice(0, 70)}" with measurable short-term relief.`,
        estEffortHrs: Math.max(24, Math.round((baseDraft.estEffortHrs || 80) * 0.5)),
        estSpending: isTwd ? 50000 : 2000,
        spendingReasoning: chinese
          ? `小型試點與流程工具導入約 ${isTwd ? "50,000" : "2,000"} ${currency}。`
          : `Focused pilot tooling and coordination materials (~${isTwd ? "50,000" : "2,000"} ${currency}).`,
        impacts: primary
          ? [buildImpactForFactor(primary, false, chinese, "for_period", 12)]
          : baseDraft.impacts
      }
    },
    {
      id: "structural-capacity-lever",
      leveragePointSummary: secondary
        ? chinese
          ? `從結構面強化「${secondary.name || secondary.symbol}」，消除反覆出現的瓶頸`
          : `Build structural capacity on "${secondary.name || secondary.symbol}" to fix root constraints`
        : chinese
          ? "從根本強化組織長期承載力與制度韌性"
          : "Structural capability investment to resolve recurring bottlenecks",
      targetFactorSymbols: secondary ? [secondary.symbol] : [],
      causalPath: secondary
        ? chinese
          ? `能力建設 → 提升 ${secondary.name || secondary.symbol} 結構韌性 → 穩定邁向願景`
          : `Structural investment -> ${secondary.name || secondary.symbol} stabilizes -> Durable shift`
        : chinese
          ? "結構投資 → 擴大系統瓶頸上限 → 長期穩定改善"
          : "Capacity investment -> Expands system bottleneck -> Sustained improvement",
      proposal: {
        ...baseDraft,
        title: chinese
          ? `根本治本方案：強化${secondary ? `「${secondary.name || secondary.symbol}」` : "系統承載力"}`
          : `Structural Fix: Strengthen ${secondary ? secondary.name || secondary.symbol : "System Capacity"}`,
        summary: chinese
          ? `從系統結構根本解決「${whatIs.slice(0, 45)}」，建立長期可維持的運作能力。`
          : `Addresses the root constraint behind "${whatIs.slice(0, 60)}" for durable long-term capacity.`,
        estEffortHrs: Math.round((baseDraft.estEffortHrs || 80) * 1.4),
        effortReasoning: chinese
          ? "包含跨團隊設計、能力培訓與制度標準化，分階段投入。"
          : "Includes cross-team design, capability building, and rollout milestones.",
        estSpending: isTwd ? 180000 : 6500,
        spendingReasoning: chinese
          ? `基礎設備或培訓建置約 ${isTwd ? "180,000" : "6,500"} ${currency}。`
          : `Infrastructure and capability rollout (~${isTwd ? "180,000" : "6,500"} ${currency}).`,
        impacts: secondary
          ? [buildImpactForFactor(secondary, false, chinese, "forever", null)]
          : baseDraft.impacts
      }
    }
  ];

  if (orderedNodes.length >= 2 || tertiary) {
    const feedbackImpacts = [];
    if (tertiary) {
      feedbackImpacts.push(buildImpactForFactor(tertiary, true, chinese, "for_period", 24));
    }
    if (primary && tertiary && primary.symbol !== tertiary.symbol) {
      feedbackImpacts.push(buildImpactForFactor(primary, false, chinese, "for_period", 24));
    }

    candidates.push({
      id: "feedback-governance-lever",
      leveragePointSummary: tertiary
        ? chinese
          ? `調整「${tertiary.name || tertiary.symbol}」與回饋機制，避免治標不治本`
          : `Rebalance feedback loop around "${tertiary.name || tertiary.symbol}" to prevent rebound`
        : chinese
          ? "建立預警與回饋調節機制，降低系統反彈風險"
          : "Introduce early feedback monitoring to prevent policy resistance",
      targetFactorSymbols: Array.from(
        new Set([tertiary?.symbol, primary?.symbol].filter(Boolean))
      ),
      causalPath: tertiary
        ? chinese
          ? `資訊回饋透明化 → 調節 ${tertiary.name || tertiary.symbol} → 強化長期平衡迴路`
          : `Feedback visibility -> Regulates ${tertiary.name || tertiary.symbol} -> Strengthens balancing loop`
        : chinese
          ? "建立量化預警迴路 → 提早修正偏差 → 維持目標穩定"
          : "Feedback loop visibility -> Early course correction -> Stable goal attainment",
      proposal: {
        ...baseDraft,
        title: chinese
          ? `回饋機制方案：建立${tertiary ? `「${tertiary.name || tertiary.symbol}」` : "預警"}調節迴路`
          : `Feedback Lever: Rebalance ${tertiary ? tertiary.name || tertiary.symbol : "System Signals"}`,
        summary: chinese
          ? `透過持續追蹤與回饋設計，確保推進「${whatCouldBe.slice(0, 45)}」時不會引發副作用。`
          : `Establishes feedback governance so pursuing "${whatCouldBe.slice(0, 60)}" avoids unintended rebound.`,
        estEffortHrs: Math.max(40, Math.round((baseDraft.estEffortHrs || 80) * 0.9)),
        estSpending: isTwd ? 90000 : 3500,
        spendingReasoning: chinese
          ? `數據追蹤機制與定期檢視成本約 ${isTwd ? "90,000" : "3,500"} ${currency}。`
          : `Monitoring setup and review cadence (~${isTwd ? "90,000" : "3,500"} ${currency}).`,
        impacts: feedbackImpacts.length ? feedbackImpacts : baseDraft.impacts
      }
    });
  }

  return {
    summary: chinese
      ? `針對核心張力提出 ${candidates.length} 個不同槓桿路徑的候選行動方案，可直接加入模擬比較效應比。`
      : `Generated ${candidates.length} candidate initiatives targeting distinct causal leverage points, ready for leverage simulation.`,
    candidates
  };
}

/**
 * Compiles a Tension Coach candidate into a full mipa action document
 * ready for `actions/addAction` and `calcWorker.js` simulation.
 */
export function compileTensionCandidateAction(
  candidate,
  confirmedTension = {},
  nodes = [],
  orgId = ""
) {
  const proposal = candidate?.proposal || {};
  const baseAction = compileActionFromProposal(proposal, nodes, orgId);

  const provenanceLines = [
    confirmedTension.coreTension ? `Core Tension: ${confirmedTension.coreTension}` : "",
    confirmedTension.whatIs ? `What Is: ${confirmedTension.whatIs}` : "",
    confirmedTension.whatCouldBe ? `What Could Be: ${confirmedTension.whatCouldBe}` : "",
    candidate?.causalPath ? `Causal Path: ${candidate.causalPath}` : ""
  ].filter(Boolean);

  const notes = [baseAction.notes, provenanceLines.join("\n")]
    .filter(Boolean)
    .join("\n\n");

  return {
    ...baseAction,
    respondsToTensionIds: confirmedTension?.tensionId ? [confirmedTension.tensionId] : [],
    notes,
    tensionContext: {
      whatIs: confirmedTension.whatIs || "",
      whatCouldBe: confirmedTension.whatCouldBe || "",
      coreTension: confirmedTension.coreTension || "",
      causalPath: candidate?.causalPath || "",
      targetFactorSymbols: Array.isArray(candidate?.targetFactorSymbols)
        ? [...candidate.targetFactorSymbols]
        : []
    }
  };
}
