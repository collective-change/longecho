// Pure catalog and keyboard-shortcut helpers for the inline Causal Glossary
// & Shortcut Drawer. Kept framework-free for deterministic unit testing.

export const GLOSSARY_CATEGORIES = ["all", "modeling", "dynamics", "actions"];

export const GLOSSARY_TERMS = [
  {
    id: "factor",
    category: "modeling",
    termKey: "glossary.factor.term",
    textKey: "glossary.factor.text",
    keywords: ["factor", "node", "variable", "因素", "變項"]
  },
  {
    id: "shortName",
    category: "modeling",
    termKey: "glossary.shortName.term",
    textKey: "glossary.shortName.text",
    keywords: ["short name", "symbol", "identifier", "代號"]
  },
  {
    id: "formula",
    category: "modeling",
    termKey: "glossary.formula.term",
    textKey: "glossary.formula.text",
    formula: "sales * 0.2",
    keywords: ["formula", "equation", "math", "公式"]
  },
  {
    id: "unit",
    category: "modeling",
    termKey: "glossary.unit.term",
    textKey: "glossary.unit.text",
    keywords: ["unit", "dimension", "currency", "usd", "twd", "單位"]
  },
  {
    id: "link",
    category: "modeling",
    termKey: "glossary.link.term",
    textKey: "glossary.link.text",
    keywords: ["link", "arrow", "dependency", "edge", "連結"]
  },
  {
    id: "delay",
    category: "modeling",
    termKey: "glossary.delay.term",
    textKey: "glossary.delay.text",
    formula: "delay(name, dt, 0)",
    formulaNoteKey: "glossaryDrawer.delayFormulaNote",
    keywords: ["delay", "stock", "lag", "dt", "延遲", "累積"]
  },
  {
    id: "step",
    category: "modeling",
    termKey: "glossary.step.term",
    textKey: "glossary.step.text",
    formula: "dt",
    keywords: ["step", "dt", "time", "timestep", "步", "時間步"]
  },
  {
    id: "tension",
    category: "dynamics",
    termKey: "glossary.tension.term",
    textKey: "glossary.tension.text",
    keywords: ["tension", "gap", "holacracy", "what is", "what could be", "組織張力", "張力"]
  },
  {
    id: "lever",
    category: "dynamics",
    termKey: "glossary.lever.term",
    textKey: "glossary.lever.text",
    keywords: ["lever", "leverage point", "meadows", "intervention", "槓桿", "槓桿點"]
  },
  {
    id: "causalLoop",
    category: "dynamics",
    termKey: "glossary.causalLoop.term",
    textKey: "glossary.causalLoop.text",
    formula: "R (Reinforcing) / B (Balancing)",
    formulaNoteKey: "glossaryDrawer.causalLoopFormulaNote",
    keywords: [
      "causal loop",
      "feedback loop",
      "reinforcing",
      "balancing",
      "cycle",
      "因果迴路",
      "反饋迴路",
      "增強迴路",
      "調節迴路"
    ]
  },
  {
    id: "keyFactors",
    category: "dynamics",
    termKey: "glossary.keyFactors.term",
    textKey: "glossary.keyFactors.text",
    keywords: ["key factors", "hourly cost", "world", "關鍵因素"]
  },
  {
    id: "action",
    category: "actions",
    termKey: "glossary.action.term",
    textKey: "glossary.action.text",
    keywords: ["action", "initiative", "intervention", "project", "行動", "方案"]
  },
  {
    id: "impact",
    category: "actions",
    termKey: "glossary.impact.term",
    textKey: "glossary.impact.text",
    keywords: ["impact", "effect", "delta", "change", "影響"]
  },
  {
    id: "netBenefit",
    category: "actions",
    termKey: "glossary.netBenefit.term",
    textKey: "glossary.netBenefit.text",
    formula: "NPV(Benefits - Costs)",
    keywords: ["net benefit", "npv", "benefit", "cost", "淨效益"]
  },
  {
    id: "leverage",
    category: "actions",
    termKey: "glossary.leverage.term",
    textKey: "glossary.leverage.text",
    formula: "(netBenefitNpv * totalRoi / C) * sign(net) = net² / [C · (C + E)]",
    formulaNoteKey: "glossaryDrawer.leverageFormulaNote",
    keywords: ["leverage", "roi", "ratio", "efficiency", "效應比", "槓桿"]
  }
];

export const SHORTCUT_ITEMS = [
  {
    id: "toggleGlossary",
    keys: ["?"],
    labelKey: "glossaryDrawer.shortcuts.toggleGlossary.label",
    descriptionKey: "glossaryDrawer.shortcuts.toggleGlossary.description",
    contextKey: "glossaryDrawer.shortcuts.toggleGlossary.context"
  },
  {
    id: "closeDrawer",
    keys: ["Esc"],
    labelKey: "glossaryDrawer.shortcuts.closeDrawer.label",
    descriptionKey: "glossaryDrawer.shortcuts.closeDrawer.description",
    contextKey: "glossaryDrawer.shortcuts.closeDrawer.context"
  },
  {
    id: "focusSearch",
    keys: ["/"],
    labelKey: "glossaryDrawer.shortcuts.focusSearch.label",
    descriptionKey: "glossaryDrawer.shortcuts.focusSearch.description",
    contextKey: "glossaryDrawer.shortcuts.focusSearch.context"
  },
  {
    id: "generateProposal",
    keys: ["Ctrl", "Enter"],
    labelKey: "glossaryDrawer.shortcuts.generateProposal.label",
    descriptionKey: "glossaryDrawer.shortcuts.generateProposal.description",
    contextKey: "glossaryDrawer.shortcuts.generateProposal.context"
  },
  {
    id: "zoomGraph",
    keys: ["Scroll"],
    labelKey: "glossaryDrawer.shortcuts.zoomGraph.label",
    descriptionKey: "glossaryDrawer.shortcuts.zoomGraph.description",
    contextKey: "glossaryDrawer.shortcuts.zoomGraph.context"
  },
  {
    id: "panDragGraph",
    keys: ["Drag"],
    labelKey: "glossaryDrawer.shortcuts.panDragGraph.label",
    descriptionKey: "glossaryDrawer.shortcuts.panDragGraph.description",
    contextKey: "glossaryDrawer.shortcuts.panDragGraph.context"
  },
  {
    id: "factorContextMenu",
    keys: ["Right-click"],
    labelKey: "glossaryDrawer.shortcuts.factorContextMenu.label",
    descriptionKey: "glossaryDrawer.shortcuts.factorContextMenu.description",
    contextKey: "glossaryDrawer.shortcuts.factorContextMenu.context"
  }
];

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);
const EDITABLE_ROLES = new Set(["textbox", "searchbox", "combobox"]);
const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"], [role="searchbox"], [role="combobox"]';

/**
 * Returns true if the event target (or an ancestor) is an editable form/text field
 * so global single-key shortcuts never interfere with user typing.
 */
export function isEditableTarget(target) {
  if (!target || typeof target !== "object") return false;

  const tagName = typeof target.tagName === "string" ? target.tagName.toUpperCase() : "";
  if (EDITABLE_TAGS.has(tagName)) return true;

  if (target.isContentEditable === true) return true;

  if (typeof target.getAttribute === "function") {
    const contentEditable = target.getAttribute("contenteditable");
    if (contentEditable === "" || contentEditable === "true") return true;

    const role = target.getAttribute("role");
    if (typeof role === "string" && EDITABLE_ROLES.has(role.toLowerCase())) return true;
  }

  if (typeof target.closest === "function") {
    if (target.closest(EDITABLE_SELECTOR)) return true;
  }

  return false;
}

/**
 * Matches an unmodified `?` keydown outside editable fields.
 * Shift is intentionally permitted because `?` requires Shift on standard keyboards.
 */
export function isGlossaryToggleEvent(event) {
  if (!event || event.defaultPrevented || event.isComposing || event.repeat) return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (isEditableTarget(event.target)) return false;
  return event.key === "?";
}

/** Matches an unmodified `Escape` keydown. */
export function isDrawerEscapeEvent(event) {
  return Boolean(
    event &&
      !event.defaultPrevented &&
      !event.isComposing &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      event.key === "Escape"
  );
}

/** Matches an unmodified `/` keydown outside editable fields to focus drawer search. */
export function isDrawerSearchFocusEvent(event) {
  return Boolean(
    event &&
      !event.defaultPrevented &&
      !event.isComposing &&
      !event.repeat &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !isEditableTarget(event.target) &&
      event.key === "/"
  );
}

/** Filters glossary terms by category and localized text/formula/keyword query. */
export function filterGlossaryTerms(terms, query = "", category = "all", translate = (k) => k) {
  const list = Array.isArray(terms) ? terms : [];
  const normalizedCategory = typeof category === "string" && category ? category : "all";
  const q = typeof query === "string" ? query.trim().toLowerCase() : "";

  return list.filter((term) => {
    if (normalizedCategory !== "all" && term.category !== normalizedCategory) return false;
    if (!q) return true;

    const haystack = [
      translate(term.termKey),
      translate(term.textKey),
      term.formula || "",
      term.formulaNoteKey ? translate(term.formulaNoteKey) : "",
      ...(Array.isArray(term.keywords) ? term.keywords : [])
    ]
      .join(" ")
      .toLowerCase();

    return haystack.includes(q);
  });
}

/** Filters keyboard/interaction shortcuts by localized label, description, context, or keys. */
export function filterShortcuts(shortcuts, query = "", translate = (k) => k) {
  const list = Array.isArray(shortcuts) ? shortcuts : [];
  const q = typeof query === "string" ? query.trim().toLowerCase() : "";
  if (!q) return list;

  return list.filter((item) => {
    const haystack = [
      translate(item.labelKey),
      translate(item.descriptionKey),
      translate(item.contextKey),
      ...(Array.isArray(item.keys) ? item.keys : [])
    ]
      .join(" ")
      .toLowerCase();

    return haystack.includes(q);
  });
}
