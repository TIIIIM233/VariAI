/**
 * Pure view model for the on-demand details panel.
 *
 * The panel is opened by the selection signal or by the toolbar toggle; these
 * helpers only decide which mode it is in and what its header and summary say.
 * Everything here is DOM-free so the rules run under `node --test`: the shell
 * owns visibility, focus and the existing forms.
 */

import { GROUP_DRAFT_HINT, selectionSummary } from "./selection.mjs";

const SINGLE_KINDS = new Set(["variable", "module", "subgraph"]);
const KIND_TITLES = { variable: "变量", module: "节点", subgraph: "子图" };

function listOf(selection) {
  return Array.isArray(selection) ? selection : [];
}

function itemName(item) {
  if (!item || typeof item !== "object") {
    return "";
  }
  if (typeof item.name === "string") {
    return item.name;
  }
  if (typeof item.name === "number" && Number.isFinite(item.name)) {
    return String(item.name);
  }
  return "";
}

/** Whether a selection change should open the details panel (non-empty selection). */
export function detailsOpenForSelection(selection) {
  return Array.isArray(selection) && selection.length > 0;
}

/**
 * The panel mode: closed unless explicitly open; empty selection is the create
 * overview; one valid item uses its kind; two or more always mean multi. A
 * malformed single item falls back to the overview instead of throwing or
 * opening an edit form for an unknown kind.
 */
export function panelMode(open, selection) {
  if (open !== true) {
    return "closed";
  }
  if (!Array.isArray(selection) || selection.length === 0) {
    return "overview";
  }
  if (selection.length > 1) {
    return "multi";
  }
  const item = selection[0];
  const kind = item && typeof item === "object" ? item.kind : "";
  return SINGLE_KINDS.has(kind) ? kind : "overview";
}

/** Header text for one panel mode; single items carry their selected name. */
export function panelTitle(mode, selection) {
  if (mode === "closed") {
    return "";
  }
  const items = listOf(selection);
  if (mode === "multi") {
    return `已选 ${items.length} 项`;
  }
  if (SINGLE_KINDS.has(mode)) {
    if (items.length !== 1) {
      return "创建与导入";
    }
    const label = KIND_TITLES[mode];
    const name = itemName(items[0]);
    return name === "" ? label : `${label} · ${name}`;
  }
  return "创建与导入";
}

/**
 * Selection counts and a readable Chinese summary. A draft hint may be passed
 * in by the shell (which owns the draft set); items explicitly marked
 * `draft: true` also surface the shared draft hint so this helper stays pure.
 * The optional `draftHint` key is omitted when there is nothing to explain.
 */
export function panelSummary(selection, hint = "") {
  const counts = selectionSummary(selection);
  const parts = [];
  if (counts.module > 0) {
    parts.push(`${counts.module} 个节点`);
  }
  if (counts.subgraph > 0) {
    parts.push(`${counts.subgraph} 个子图`);
  }
  if (counts.variable > 0) {
    parts.push(`${counts.variable} 个变量`);
  }
  const text = counts.count === 0
    ? "未选择"
    : `已选 ${counts.count} 项：${parts.join(" · ")}`;
  let draftHint = "";
  if (typeof hint === "string") {
    draftHint = hint.trim();
  } else if (hint && typeof hint === "object") {
    if (typeof hint.draftHint === "string") {
      draftHint = hint.draftHint.trim();
    } else if (typeof hint.hint === "string") {
      draftHint = hint.hint.trim();
    } else if (Array.isArray(hint.draftNames) && hint.draftNames.length > 0) {
      draftHint = GROUP_DRAFT_HINT;
    }
  }
  if (draftHint === "" && Array.isArray(selection)
      && selection.some((item) => item && item.draft === true)) {
    draftHint = GROUP_DRAFT_HINT;
  }
  return draftHint === "" ? { text, counts } : { text, counts, draftHint };
}

/**
 * Decide what Enter on the shared #subgraph-name input means in the current
 * panel mode. The shell passes the event flags; nothing here reads the DOM.
 * - overview creates a new blank subgraph, unless #add-subgraph is disabled
 * - single-module and multi selection run the visible group action, unless
 *   #group-selection is disabled
 * - every other mode is inert, so Enter can never fall through to a blank
 *   subgraph; IME composition (isComposing or keyCode 229), repeated keys,
 *   other keys and a busy document always resolve to "none".
 */
export function subgraphNameEnterAction({
  mode = "",
  key = "Enter",
  composing = false,
  keyCode = 0,
  repeat = false,
  addDisabled = false,
  groupDisabled = false,
  busy = false,
} = {}) {
  if (key !== "Enter" || composing === true || keyCode === 229
      || repeat === true || busy === true) {
    return "none";
  }
  if (mode === "overview") {
    return addDisabled === true ? "none" : "create";
  }
  if (mode === "module" || mode === "multi") {
    return groupDisabled === true ? "none" : "group";
  }
  return "none";
}
