/**
 * Read-only in-place preview rendering for expanded subgraphs.
 *
 * `appendSubgraphView(group, module, { onToggle })` adds the small expand /
 * collapse button to an already drawn subgraph node group and, when the
 * layout entry carries a `.preview` produced by subgraph-preview.mjs, paints
 * the card's read-only inner world: real modules, variable chips, routed
 * wires, nested subgraphs and boundary connectors. Everything here is
 * presentation only: no document, layout or history state is touched, and the
 * inner marks never take business pointer input.
 *
 * Routes the preview's settlement could not place carry `netIssue`: they are
 * painted as two short disconnected end marks (never as the whole line) without
 * an arrow, and the card corner counts the unplaced branches (or says 未校验
 * when the preview could not be revalidated at all), so a thumbnail never
 * pretends an unrouted net is wired.
 */

import {
  arrowForRoute,
  edgePathData,
  portY,
  variableCenter,
} from "./routing.mjs";
import { chipNameWidth, chipShapeWidth } from "./layout.mjs";
import { planPreviewRoutes } from "./subgraph-preview.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";
const HEADER = 40;
const ELLIPSIS = "…";
const READ_ONLY_HINT = "只读预览";
const EMPTY_HINT = "空子图";
const HINT_GAP = 10;
const MINI_NODE_INSET = 10;
const MINI_OPEN_INSET = 12;
const MINI_VAR_INSET = 4;
const OP_CHIP_INSET = 5;
const WIDTH_SAFETY = 1.04;
const BOUNDARY_GUTTER = 8;
const BOUNDARY_ENTRY_GAP = 8;
const BOUNDARY_CORNER = 4;
// An unplaced branch must not read as a connected wire: faded dashes, a dashed
// ring at its anchor, no arrow and no hit target.
const ISSUE_DASH = "3 2.6";
const ISSUE_OPACITY = "0.62";
const ISSUE_STATUS_OPACITY = "0.72";
const ISSUE_STATUS_SIZE = "9.2";
// An unplaced branch keeps only these short marks at its two ends: long enough
// to locate the endpoints, short enough that the middle stays visibly open.
const ISSUE_STUB = 7;
const ISSUE_RING = 2.6;
const ISSUE_KINDS = ["pending", "fixed", "blocked"];
const ISSUE_LABELS = {
  pending: "待布线",
  fixed: "固定路径冲突",
  blocked: "本轮未找到通路",
};

// Estimated advances for the preview's own type scale. The base figures come
// from the same proportional/monospace tables the editor chips use, so a
// label fitted here also stays inside its box when the browser advances vary
// by a few percent across platforms.
const LABEL_SIZES = {
  name: 12.2,
  open: 12.6,
  variable: 10.6,
  op: 8.8,
  hint: 9.4,
  header: 13.2,
  eyebrow: 9.2,
};

function labelWidth(text, kind) {
  const value = typeof text === "string" ? text : String(text ?? "");
  if (value === "") {
    return 0;
  }
  const size = LABEL_SIZES[kind] || LABEL_SIZES.name;
  if (kind === "op") {
    return (chipShapeWidth(value) * (size / 10.4) + Array.from(value).length * 0.02 * size) * WIDTH_SAFETY;
  }
  const width = chipNameWidth(value) * (size / 12.6) * WIDTH_SAFETY;
  if (kind === "eyebrow") {
    return (width + Array.from(value).length * 0.16 * size) * WIDTH_SAFETY;
  }
  return width;
}

/**
 * Shorten an overlong label to its room, preferring the distinguishing head
 * and tail segments separated by an ellipsis. A label that already fits is
 * returned untouched, so ordinary short names paint exactly as before.
 */
function fitLabel(text, maxWidth, kind) {
  const full = typeof text === "string" ? text : String(text ?? "");
  if (full === "") {
    return "";
  }
  const room = Number.isFinite(maxWidth) ? Math.max(0, maxWidth) : 0;
  if (labelWidth(full, kind) <= room + 1e-6) {
    return full;
  }
  const size = LABEL_SIZES[kind] || LABEL_SIZES.name;
  const ellipsisWidth = size;
  if (room <= ellipsisWidth + 1e-6) {
    return "";
  }
  const chars = Array.from(full);
  if (chars.length <= 1) {
    return ELLIPSIS;
  }
  const available = room - ellipsisWidth;
  const head = [chars[0]];
  const tail = [chars[chars.length - 1]];
  let headWidth = labelWidth(head[0], kind);
  let tailWidth = labelWidth(tail[0], kind);
  if (headWidth + tailWidth > available + 1e-6) {
    let used = 0;
    let out = "";
    for (const char of chars) {
      const advance = labelWidth(char, kind);
      if (used + advance + ellipsisWidth > room + 1e-6) {
        break;
      }
      used += advance;
      out += char;
    }
    return out ? out + ELLIPSIS : "";
  }
  if (chars.length === 2) {
    return head[0] + ELLIPSIS + tail[0];
  }
  let headExtra = (available - headWidth - tailWidth) * 0.56;
  let tailExtra = available - headWidth - tailWidth - headExtra;
  for (let index = 1; index < chars.length - 1; index += 1) {
    const advance = labelWidth(chars[index], kind);
    if (advance > headExtra + 1e-6) {
      break;
    }
    head.push(chars[index]);
    headWidth += advance;
    headExtra -= advance;
  }
  for (let index = chars.length - 2; index >= head.length; index -= 1) {
    const advance = labelWidth(chars[index], kind);
    if (advance > tailExtra + 1e-6) {
      break;
    }
    tail.unshift(chars[index]);
    tailWidth += advance;
    tailExtra -= advance;
  }
  let headText = head.join("");
  let tailText = tail.join("");
  if (headText && tailText) {
    headText = headText.replace(/\s+$/, "") || headText;
    tailText = tailText.replace(/^\s+/, "") || tailText;
  }
  return headText + ELLIPSIS + tailText;
}

function fittedText(doc, attrs, fullText, kind, maxWidth) {
  const full = typeof fullText === "string" ? fullText : String(fullText ?? "");
  const shown = fitLabel(full, maxWidth, kind);
  const node = svg(doc, "text", attrs, shown);
  if (shown !== full) {
    node.setAttribute("aria-label", full);
  }
  return node;
}

function isEmptyLayout(layout) {
  return layout.modules.length === 0 && layout.variables.length === 0;
}

function emptyHint(doc, frame) {
  const bodyHeight = Math.max(frame.h - HEADER, 24);
  return svg(doc, "text", {
    class: "sg-empty-hint",
    x: round(frame.x + frame.w / 2),
    y: round(frame.y + HEADER + bodyHeight / 2 + 3.6),
    "text-anchor": "middle",
  }, EMPTY_HINT);
}

function round(value) {
  return Math.round(value * 100) / 100;
}

function finite(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function svg(doc, tag, attrs = {}, text) {
  const node = doc.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value !== null && value !== undefined) {
      node.setAttribute(name, String(value));
    }
  }
  if (text !== undefined) {
    node.textContent = String(text);
  }
  return node;
}

function safeLayout(layout) {
  const source = layout && typeof layout === "object" ? layout : {};
  if (Array.isArray(source.modules) && Array.isArray(source.variables) && Array.isArray(source.edges)) {
    return source;
  }
  return {
    ...source,
    modules: Array.isArray(source.modules) ? source.modules : [],
    variables: Array.isArray(source.variables) ? source.variables : [],
    edges: Array.isArray(source.edges) ? source.edges : [],
  };
}

/** The route plan bound to this exact layout/nodes pair, replanned when stale. */
function routesFor(layout, nodes, routePlan) {
  try {
    if (routePlan && routePlan.layout === layout && routePlan.nodes === nodes
      && Array.isArray(routePlan.routes)) {
      return routePlan;
    }
    return planPreviewRoutes(layout, nodes);
  } catch {
    return { routes: [], thumbnail: false, settled: true };
  }
}

/** The settlement issue that forbids painting this route as connected. */
function routeIssue(route) {
  const issue = route && route.netIssue;
  return issue && typeof issue === "object" ? issue : null;
}

function issueLabel(issue) {
  return ISSUE_LABELS[issue.kind] || ISSUE_LABELS.pending;
}

function issueDescription(route, issue) {
  const name = route && route.variable && typeof route.variable.name === "string"
    ? route.variable.name + "："
    : "";
  const other = typeof issue.other === "string" && issue.other
    ? "，与变量 " + issue.other + " 冲突"
    : "";
  return name + issueLabel(issue) + other;
}

/** Where an unplaced branch is marked: its issue point, else its port, else its start. */
function issuePoint(route, issue) {
  if (Number.isFinite(issue.x) && Number.isFinite(issue.y)) {
    return { x: issue.x, y: issue.y };
  }
  const port = route && route.port;
  if (port && Number.isFinite(port.x) && Number.isFinite(port.y)) {
    return { x: port.x, y: port.y };
  }
  for (const segment of route && Array.isArray(route.segments) ? route.segments : []) {
    const point = segment && segment.p0;
    if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
      return { x: point.x, y: point.y };
    }
  }
  return null;
}

/** Dashed ring at the anchor of a branch that has no drawable segments left. */
function issueAnchorMark(doc, route, issue) {
  const node = svg(doc, "g", { class: "sg-mini-edge-anchor" });
  node.append(svg(doc, "title", {}, issueDescription(route, issue)));
  const point = issuePoint(route, issue);
  if (point) {
    node.append(svg(doc, "circle", {
      cx: round(point.x),
      cy: round(point.y),
      r: 2.4,
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.1",
      "stroke-dasharray": ISSUE_DASH,
      opacity: ISSUE_OPACITY,
    }));
  }
  return node;
}

/** One short mark from `from` toward `toward`, clamped to `length`. */
function issueStub(from, toward, length) {
  const dx = toward.x - from.x;
  const dy = toward.y - from.y;
  const span = Math.hypot(dx, dy);
  if (!(span > 1e-6)) {
    return null;
  }
  const t = Math.min(1, length / span);
  return {
    from: { x: round(from.x), y: round(from.y) },
    to: { x: round(from.x + dx * t), y: round(from.y + dy * t) },
  };
}

/** Small dashed ring: the only mark left when a branch has no usable direction. */
function issueRingData(point) {
  const center = point || { x: 0, y: 0 };
  const left = round(center.x - ISSUE_RING);
  const right = round(center.x + ISSUE_RING);
  const y = round(center.y);
  return "M " + left + " " + y
    + " A " + ISSUE_RING + " " + ISSUE_RING + " 0 1 1 " + right + " " + y
    + " A " + ISSUE_RING + " " + ISSUE_RING + " 0 1 1 " + left + " " + y;
}

/**
 * An unplaced branch is never painted as a wire, not even faded: only the two
 * ends keep a short mark along their own tangent, so both endpoints stay
 * locatable while the middle of the path is visibly open. Degenerate geometry
 * keeps a small ring instead of the whole line.
 */
function issueDisconnectedData(segments) {
  const first = segments[0];
  const last = segments[segments.length - 1];
  const start = first && first.p0;
  const startToward = first && first.p1;
  const end = last && (last.type === "cubic" ? last.p3 : last.p1);
  const endToward = last && (last.type === "cubic" ? last.p2 : last.p0);
  const startStub = start && startToward ? issueStub(start, startToward, ISSUE_STUB) : null;
  const endStub = end && endToward ? issueStub(end, endToward, ISSUE_STUB) : null;
  if (!startStub || !endStub) {
    return issueRingData(end || start);
  }
  return "M " + startStub.from.x + " " + startStub.from.y
    + " L " + startStub.to.x + " " + startStub.to.y
    + " M " + endStub.from.x + " " + endStub.from.y
    + " L " + endStub.to.x + " " + endStub.to.y;
}

/** Edge/unplaced counts of one painted route plan, including its validation state. */
function statusSummary(plan) {
  const routes = plan && Array.isArray(plan.routes) ? plan.routes : [];
  const counts = { pending: 0, fixed: 0, blocked: 0 };
  for (const route of routes) {
    const issue = routeIssue(route);
    if (!issue) {
      continue;
    }
    counts[ISSUE_KINDS.includes(issue.kind) ? issue.kind : "pending"] += 1;
  }
  return {
    total: routes.length,
    counts,
    unsettled: counts.pending + counts.fixed + counts.blocked,
    unvalidated: Boolean(plan && plan.thumbnail === true && plan.settled === false),
  };
}

function statusText(summary) {
  if (summary.unsettled > 0) {
    return summary.total + " 条线 · " + summary.unsettled + " 条未布通";
  }
  return summary.total + " 条线 · 未校验";
}

function statusDetail(summary) {
  const parts = ISSUE_KINDS.map((kind) => ISSUE_LABELS[kind] + " " + summary.counts[kind]);
  return summary.total + " 条连接：" + parts.join("，")
    + (summary.unvalidated ? "；本轮未做冲突校验" : "");
}

/** Corner note: count of unplaced branches, or the explicit "unvalidated" state. */
function appendRouteStatus(doc, container, frame, plan) {
  const summary = statusSummary(plan);
  if (summary.unsettled === 0 && !summary.unvalidated) {
    return null;
  }
  const node = svg(doc, "text", {
    class: "sg-preview-issue",
    x: round(frame.x + frame.w - 10),
    y: round(frame.y + frame.h - 8),
    "text-anchor": "end",
    fill: "currentColor",
    opacity: ISSUE_STATUS_OPACITY,
    "font-size": ISSUE_STATUS_SIZE,
    "font-weight": "600",
  }, statusText(summary));
  node.setAttribute("aria-label", statusDetail(summary));
  container.append(node);
  return node;
}

function previewGeometry(module, preview) {
  const fallbackScale = 1;
  const scale = Number.isFinite(preview && preview.scale) && preview.scale > 0
    ? preview.scale
    : fallbackScale;
  const dx = finite(preview && preview.dx, finite(module.x, 0) + 12);
  const dy = finite(preview && preview.dy, finite(module.y, 0) + HEADER + 8);
  return { scale, dx, dy };
}

function chevronData(points) {
  const [left, tip, right] = points;
  return `M ${round(left.x)} ${round(left.y)} L ${round(tip.x)} ${round(tip.y)} L ${round(right.x)} ${round(right.y)}`;
}

function startChevron(segments) {
  for (const segment of Array.isArray(segments) ? segments : []) {
    if (!segment || !segment.p0) {
      continue;
    }
    const next = segment.type === "cubic" ? segment.p1 : segment.p1;
    if (!next) {
      continue;
    }
    const dx = next.x - segment.p0.x;
    const dy = next.y - segment.p0.y;
    const length = Math.hypot(dx, dy);
    if (length < 1e-6) {
      continue;
    }
    const ux = dx / length;
    const uy = dy / length;
    const tip = { x: segment.p0.x + ux * 10, y: segment.p0.y + uy * 10 };
    const base = { x: tip.x - ux * 3.4, y: tip.y - uy * 3.4 };
    return [
      { x: base.x - uy * 3.1, y: base.y + ux * 3.1 },
      tip,
      { x: base.x + uy * 3.1, y: base.y - ux * 3.1 },
    ];
  }
  return null;
}

function routeArrows(doc, route) {
  const arrows = [];
  if (route.fromVariable === true) {
    const arrow = arrowForRoute(route);
    if (arrow && Array.isArray(arrow.points)) {
      arrows.push(svg(doc, "path", {
        class: "sg-mini-arrow",
        d: chevronData(arrow.points),
      }));
    }
    return arrows;
  }
  const points = startChevron(route.segments);
  if (points) {
    arrows.push(svg(doc, "path", {
      class: "sg-mini-arrow",
      d: chevronData(points),
    }));
  }
  return arrows;
}

function boundaryPath(start, end) {
  const dx = end.x - start.x;
  const sign = dx < 0 ? -1 : 1;
  const lead = Math.max(6, Math.min(36, Math.abs(dx) * 0.42)) * sign;
  return `M ${round(start.x)} ${round(start.y)} C ${round(start.x + lead)} ${round(start.y)} ${round(end.x - lead)} ${round(end.y)} ${round(end.x)} ${round(end.y)}`;
}

function svgMove(point) {
  return `M ${round(point.x)} ${round(point.y)}`;
}

function svgLine(point) {
  return ` L ${round(point.x)} ${round(point.y)}`;
}

function svgCubic(control1, control2, end) {
  return ` C ${round(control1.x)} ${round(control1.y)} ${round(control2.x)} ${round(control2.y)} ${round(end.x)} ${round(end.y)}`;
}

/** A corner turned through a quadratic control point at the corner itself. */
function svgTurn(from, corner, to) {
  const control1 = {
    x: from.x + (2 / 3) * (corner.x - from.x),
    y: from.y + (2 / 3) * (corner.y - from.y),
  };
  const control2 = {
    x: to.x + (2 / 3) * (corner.x - to.x),
    y: to.y + (2 / 3) * (corner.y - to.y),
  };
  return svgCubic(control1, control2, to);
}

/** Inner-boundary curve with horizontal tangents; no minimum lead, so near-vertical joins do not wiggle. */
function smoothBoundaryCubic(from, to) {
  const dx = to.x - from.x;
  const sign = dx < 0 ? -1 : 1;
  const lead = dx === 0 ? 0 : Math.min(36, Math.abs(dx) * 0.42) * sign;
  return svgCubic(
    { x: from.x + lead, y: from.y },
    { x: to.x - lead, y: to.y },
    to,
  );
}

/** Header-band input wire: hug the left gutter, enter the body, then curve to the node. */
function leftHeaderBoundary(start, end, module) {
  const gutter = module.x + BOUNDARY_GUTTER;
  const headerBottom = module.y + HEADER;
  const entryY = Math.min(headerBottom + BOUNDARY_ENTRY_GAP, Math.max(headerBottom + 2, end.y));
  const radius = Math.min(BOUNDARY_CORNER, BOUNDARY_GUTTER / 2);
  let path = svgMove(start);
  if (gutter - radius > start.x + 1e-6) {
    const beforeTurn = { x: gutter - radius, y: start.y };
    path += svgLine(beforeTurn);
    path += svgTurn(beforeTurn, { x: gutter, y: start.y }, { x: gutter, y: start.y + radius });
  } else {
    path += svgLine({ x: gutter, y: start.y });
  }
  const downStop = entryY - radius;
  if (downStop > start.y + radius + 1e-6) {
    path += svgLine({ x: gutter, y: downStop });
    path += svgTurn({ x: gutter, y: downStop }, { x: gutter, y: entryY }, { x: gutter + radius, y: entryY });
    path += smoothBoundaryCubic({ x: gutter + radius, y: entryY }, end);
  } else {
    path += svgLine({ x: gutter, y: entryY });
    path += smoothBoundaryCubic({ x: gutter, y: entryY }, end);
  }
  return path;
}

/** Header-band output wire: leave the node inside the body, hug the right gutter, then reach the port. */
function rightHeaderBoundary(start, end, module) {
  const gutter = module.x + module.w - BOUNDARY_GUTTER;
  const headerBottom = module.y + HEADER;
  const entryY = Math.min(headerBottom + BOUNDARY_ENTRY_GAP, Math.max(headerBottom + 2, start.y));
  const radius = Math.min(BOUNDARY_CORNER, BOUNDARY_GUTTER / 2);
  const hinge = { x: gutter - radius, y: entryY };
  let path = svgMove(start);
  path += smoothBoundaryCubic(start, hinge);
  const cornerEnd = { x: gutter, y: entryY - radius };
  path += svgTurn(hinge, { x: gutter, y: entryY }, cornerEnd);
  const upStop = end.y + radius;
  if (upStop < cornerEnd.y - 1e-6) {
    path += svgLine({ x: gutter, y: upStop });
    path += svgTurn({ x: gutter, y: upStop }, { x: gutter, y: end.y }, { x: gutter + radius, y: end.y });
    path += svgLine(end);
  } else {
    path += svgLine({ x: gutter, y: end.y });
    path += svgLine(end);
  }
  return path;
}

function frameBoundaryPath(start, end, module, side) {
  const frame = module && [module.x, module.y, module.w, module.h].every(Number.isFinite);
  if (frame && side === "left" && start.y < module.y + HEADER) {
    return leftHeaderBoundary(start, end, module);
  }
  if (frame && side === "right" && end.y < module.y + HEADER) {
    return rightHeaderBoundary(start, end, module);
  }
  return boundaryPath(start, end);
}

function boundaryLayer(doc, module, preview, mapPoint) {
  const layer = svg(doc, "g", { class: "sg-preview-boundaries" });
  const variables = new Map();
  for (const variable of safeLayout(preview && preview.layout).variables) {
    if (variable && typeof variable.name === "string") {
      variables.set(variable.name, variable);
    }
  }
  const inputs = Array.isArray(module.inputs) ? module.inputs : [];
  const outputs = Array.isArray(module.outputs) ? module.outputs : [];
  inputs.forEach((name, index) => {
    const variable = variables.get(name);
    if (!variable) {
      return;
    }
    const start = { x: module.x, y: portY(module, index, inputs.length) };
    const end = mapPoint(variableCenter(variable));
    layer.append(svg(doc, "path", {
      class: "sg-mini-edge sg-mini-boundary",
      d: frameBoundaryPath(start, end, module, "left"),
    }));
  });
  outputs.forEach((name, index) => {
    const variable = variables.get(name);
    if (!variable) {
      return;
    }
    const start = mapPoint(variableCenter(variable));
    const end = { x: module.x + module.w, y: portY(module, index, outputs.length) };
    layer.append(svg(doc, "path", {
      class: "sg-mini-edge sg-mini-boundary",
      d: frameBoundaryPath(start, end, module, "right"),
    }));
  });
  return layer;
}

function appendPorts(doc, parent, module, nodes) {
  const dec = (side) => {
    if (module.kind === "subgraph") {
      return Array.isArray(module[side]) ? module[side] : [];
    }
    const node = nodes && typeof nodes === "object" ? nodes[module.name] : null;
    return node && Array.isArray(node[side]) ? node[side] : [];
  };
  const inputs = dec("inputs");
  const outputs = dec("outputs");
  inputs.forEach((_name, index) => {
    parent.append(svg(doc, "circle", {
      class: "sg-mini-port",
      cx: round(module.x),
      cy: round(portY(module, index, inputs.length)),
      r: 2.3,
    }));
  });
  outputs.forEach((_name, index) => {
    parent.append(svg(doc, "circle", {
      class: "sg-mini-port",
      cx: round(module.x + module.w),
      cy: round(portY(module, index, outputs.length)),
      r: 2.3,
    }));
  });
}

function drawMiniNode(doc, parent, module, nodes) {
  const subgraph = module.kind === "subgraph";
  const fullName = typeof module.name === "string" ? module.name : "";
  const op = !subgraph && typeof module.op === "string" ? module.op : "";
  const group = svg(doc, "g", {
    class: "sg-mini-node" + (subgraph ? " sg-mini-subgraph" : ""),
  });
  group.append(svg(doc, "title", {}, op ? fullName + " · " + op : fullName));
  group.append(svg(doc, "rect", {
    class: "sg-mini-box",
    x: round(module.x),
    y: round(module.y),
    width: round(module.w),
    height: round(module.h),
    rx: subgraph ? 11 : 9,
    ry: subgraph ? 11 : 9,
  }));
  appendPorts(doc, group, module, nodes);
  const centerX = module.x + module.w / 2;
  const centerY = module.y + module.h / 2;
  const nameRoom = Math.max(0, module.w - 2 * MINI_NODE_INSET);
  if (subgraph) {
    group.append(
      fittedText(doc, {
        class: "sg-mini-eyebrow",
        x: round(centerX),
        y: round(centerY - 4),
        "text-anchor": "middle",
      }, "子图", "name", nameRoom),
      fittedText(doc, {
        class: "sg-mini-name",
        x: round(centerX),
        y: round(centerY + 11),
        "text-anchor": "middle",
      }, fullName, "name", nameRoom),
    );
  } else if (op) {
    const opWidth = Math.min(Math.max(module.w - 16, 24), Math.max(22, op.length * 6.2 + 12));
    group.append(
      fittedText(doc, {
        class: "sg-mini-name",
        x: round(centerX),
        y: round(centerY - 5),
        "text-anchor": "middle",
      }, fullName, "name", nameRoom),
      svg(doc, "rect", {
        class: "sg-mini-op-chip",
        x: round(centerX - opWidth / 2),
        y: round(centerY + 2),
        width: round(opWidth),
        height: 15,
        rx: 4.5,
        ry: 4.5,
      }),
      fittedText(doc, {
        class: "sg-mini-op",
        x: round(centerX),
        y: round(centerY + 12.6),
        "text-anchor": "middle",
      }, op, "op", Math.max(0, opWidth - 2 * OP_CHIP_INSET)),
    );
  } else {
    group.append(fittedText(doc, {
      class: "sg-mini-name",
      x: round(centerX),
      y: round(centerY + 4),
      "text-anchor": "middle",
    }, fullName, "name", nameRoom));
  }
  parent.append(group);
}

function drawMiniVariable(doc, parent, variable) {
  const group = svg(doc, "g", { class: "sg-mini-var" });
  const name = variable && typeof variable.name === "string" ? variable.name : "";
  group.append(svg(doc, "title", {}, name));
  group.append(svg(doc, "rect", {
    class: "sg-mini-var-box",
    x: round(variable.x),
    y: round(variable.y),
    width: round(variable.w),
    height: round(variable.h),
    rx: Math.min(10, variable.h / 2),
    ry: Math.min(10, variable.h / 2),
  }));
  group.append(fittedText(doc, {
    class: "sg-mini-var-name",
    x: round(variable.x + variable.w / 2),
    y: round(variable.y + variable.h / 2 + 3.6),
    "text-anchor": "middle",
  }, name, "variable", Math.max(0, variable.w - 2 * MINI_VAR_INSET)));
  parent.append(group);
}

function drawMiniOpen(doc, parent, module, preview) {
  const { scale, dx, dy } = previewGeometry(module, preview);
  const fullName = typeof module.name === "string" ? module.name : "";
  const group = svg(doc, "g", { class: "sg-mini-node sg-mini-subgraph sg-mini-open" });
  group.append(svg(doc, "title", {}, fullName));
  group.append(svg(doc, "rect", {
    class: "sg-mini-open-frame",
    x: round(module.x),
    y: round(module.y),
    width: round(module.w),
    height: round(module.h),
    rx: 11,
    ry: 11,
  }));
  group.append(svg(doc, "line", {
    class: "sg-mini-open-rule",
    x1: round(module.x),
    y1: round(module.y + HEADER),
    x2: round(module.x + module.w),
    y2: round(module.y + HEADER),
  }));
  const headerLeft = module.x + MINI_OPEN_INSET;
  const headerRight = module.x + module.w - MINI_OPEN_INSET;
  const headerRoom = Math.max(0, headerRight - headerLeft);
  const fullWidth = labelWidth(fullName, "open");
  const hintWidth = labelWidth(READ_ONLY_HINT, "hint");
  const showHint = fullWidth + HINT_GAP + hintWidth <= headerRoom + 1e-6;
  const nameRoom = showHint ? headerRoom - HINT_GAP - hintWidth : headerRoom;
  group.append(fittedText(doc, {
    class: "sg-mini-name sg-mini-open-name",
    x: round(headerLeft),
    y: round(module.y + 25),
    "text-anchor": "start",
  }, fullName, "open", nameRoom));
  const mapPoint = (point) => ({ x: dx + scale * point.x, y: dy + scale * point.y });
  group.append(boundaryLayer(doc, module, preview, mapPoint));
  const content = svg(doc, "g", {
    class: "sg-preview-content",
    transform: "translate(" + round(dx) + " " + round(dy) + ") scale(" + round(scale) + ")",
  });
  const layout = safeLayout(preview && preview.layout);
  const nodes = preview && preview.nodes && typeof preview.nodes === "object" ? preview.nodes : {};
  const plan = drawScope(doc, content, layout, nodes, preview && preview.routePlan);
  group.append(content);
  appendRouteStatus(doc, group, module, plan);
  if (showHint) {
    group.append(svg(doc, "text", {
      class: "sg-preview-hint",
      x: round(headerRight),
      y: round(module.y + 25.5),
      "text-anchor": "end",
    }, READ_ONLY_HINT));
  }
  if (isEmptyLayout(layout)) {
    group.append(emptyHint(doc, module));
  }
  appendPorts(doc, group, module, null);
  parent.append(group);
}

/**
 * Paint the inner world of one card and return the route plan it painted, so
 * the caller can label the same counts without planning twice. A route with
 * `netIssue` is a failed settlement, not a wire: only two short disconnected
 * end marks are painted (no arrow, never the whole line); a route with no
 * segments left only marks its anchor point.
 */
function drawScope(doc, container, layout, nodes, routePlan) {
  const plan = routesFor(layout, nodes, routePlan);
  const edges = svg(doc, "g", { class: "sg-mini-edges" });
  for (const route of plan.routes) {
    if (!route || typeof route !== "object") {
      continue;
    }
    const segments = Array.isArray(route.segments) ? route.segments : [];
    const issue = routeIssue(route);
    if (segments.length === 0) {
      if (issue) {
        edges.append(issueAnchorMark(doc, route, issue));
      }
      continue;
    }
    if (issue) {
      const path = svg(doc, "path", {
        class: "sg-mini-edge sg-mini-edge-pending",
        d: issueDisconnectedData(segments),
        "stroke-dasharray": ISSUE_DASH,
        opacity: ISSUE_OPACITY,
      });
      path.append(svg(doc, "title", {}, issueDescription(route, issue)));
      edges.append(path);
      continue;
    }
    edges.append(svg(doc, "path", {
      class: "sg-mini-edge",
      d: edgePathData(segments),
    }));
    for (const arrow of routeArrows(doc, route)) {
      edges.append(arrow);
    }
  }
  container.append(edges);
  for (const module of layout.modules) {
    if (!module || typeof module !== "object") {
      continue;
    }
    if (module.kind === "subgraph" && module.preview) {
      drawMiniOpen(doc, container, module, module.preview);
    } else {
      drawMiniNode(doc, container, module, nodes);
    }
  }
  for (const variable of layout.variables) {
    if (!variable || typeof variable !== "object") {
      continue;
    }
    drawMiniVariable(doc, container, variable);
  }
  return plan;
}

function moveExistingTitles(group, module) {
  const name = group.querySelector(".node-name");
  if (name) {
    name.setAttribute("text-anchor", "start");
    name.setAttribute("x", String(round(module.x + 42)));
    name.setAttribute("y", String(round(module.y + 25.5)));
  }
  const eyebrow = group.querySelector(".node-eyebrow");
  if (eyebrow) {
    eyebrow.setAttribute("text-anchor", "end");
    eyebrow.setAttribute("x", String(round(module.x + module.w - 14)));
    eyebrow.setAttribute("y", String(round(module.y + 25.5)));
  }
  const hint = group.querySelector(".node-upgrade-hint");
  if (hint) {
    hint.setAttribute("text-anchor", "end");
    hint.setAttribute("x", String(round(module.x + module.w - 14)));
    hint.setAttribute("y", String(round(module.y + 11.5)));
  }
}

function fitExpandedHeader(doc, group, module, previewEl) {
  const name = group.querySelector(".node-name");
  if (!name) {
    return;
  }
  const eyebrow = group.querySelector(".node-eyebrow");
  const eyebrowText = eyebrow ? eyebrow.textContent : "";
  const eyebrowWidth = eyebrowText ? labelWidth(eyebrowText, "eyebrow") : 0;
  const rightEdge = module.x + module.w - 14;
  const left = module.x + 42;
  const right = rightEdge - (eyebrowWidth > 0 ? eyebrowWidth + 12 : 0);
  const room = Math.max(0, right - left);
  const fullName = name.getAttribute("aria-label") || name.textContent || "";
  const fullWidth = labelWidth(fullName, "header");
  const hintWidth = labelWidth(READ_ONLY_HINT, "hint");
  // Only use the spare header room for the read-only hint when the complete
  // name and the version badge still fit beside it.
  const showHint = fullWidth + HINT_GAP + hintWidth <= room + 1e-6;
  const nameRoom = showHint ? room - HINT_GAP - hintWidth : room;
  const shown = fitLabel(fullName, nameRoom, "header");
  if (shown !== fullName) {
    name.textContent = shown;
    name.setAttribute("aria-label", fullName);
  }
  if (showHint) {
    previewEl.append(svg(doc, "text", {
      class: "sg-preview-hint",
      x: round(right),
      y: round(module.y + 25.5),
      "text-anchor": "end",
    }, READ_ONLY_HINT));
  }
}

function buildPreview(doc, group, module, preview) {
  const root = svg(doc, "g", {
    class: "sg-preview",
    "pointer-events": "none",
    "aria-hidden": "true",
  });
  root.append(svg(doc, "rect", {
    class: "sg-preview-frame",
    x: round(module.x),
    y: round(module.y),
    width: round(module.w),
    height: round(module.h),
    rx: 14,
    ry: 14,
  }));
  root.append(svg(doc, "line", {
    class: "sg-preview-rule",
    x1: round(module.x),
    y1: round(module.y + HEADER),
    x2: round(module.x + module.w),
    y2: round(module.y + HEADER),
  }));
  const { scale, dx, dy } = previewGeometry(module, preview);
  const mapPoint = (point) => ({ x: dx + scale * point.x, y: dy + scale * point.y });
  root.append(boundaryLayer(doc, module, preview, mapPoint));
  const content = svg(doc, "g", {
    class: "sg-preview-content",
    transform: "translate(" + round(dx) + " " + round(dy) + ") scale(" + round(scale) + ")",
  });
  const layout = safeLayout(preview && preview.layout);
  const nodes = preview && preview.nodes && typeof preview.nodes === "object" ? preview.nodes : {};
  const plan = drawScope(doc, content, layout, nodes, preview && preview.routePlan);
  root.append(content);
  appendRouteStatus(doc, root, module, plan);
  if (isEmptyLayout(layout)) {
    root.append(emptyHint(doc, module));
  }
  return root;
}

function buildToggle(doc, module, expanded, onToggle) {
  const centerX = round(module.x + (expanded ? 20 : 13));
  const centerY = round(module.y + (expanded ? 20 : 13));
  const radius = expanded ? 10 : 8;
  const label = (expanded ? "收起子图 " : "展开子图 ") + (module.name || "");
  const toggle = svg(doc, "g", {
    class: "sg-toggle",
    role: "button",
    tabindex: "0",
    "aria-label": label,
    "aria-expanded": expanded ? "true" : "false",
  });
  toggle.append(
    svg(doc, "circle", {
      class: "sg-toggle-hit",
      cx: centerX,
      cy: centerY,
      r: expanded ? 16 : 14,
    }),
    svg(doc, "circle", {
      class: "sg-toggle-face",
      cx: centerX,
      cy: centerY,
      r: radius,
    }),
    svg(doc, "text", {
      class: "sg-toggle-glyph",
      x: centerX,
      y: centerY,
      "text-anchor": "middle",
      "dominant-baseline": "central",
      "aria-hidden": "true",
    }, expanded ? "−" : "+"),
  );
  const stop = (event) => {
    if (event && typeof event.stopPropagation === "function") {
      event.stopPropagation();
    }
  };
  const fire = (event) => {
    if (typeof onToggle === "function") {
      onToggle(event);
    }
  };
  toggle.addEventListener("pointerdown", (event) => {
    stop(event);
  });
  toggle.addEventListener("mousedown", (event) => {
    stop(event);
  });
  toggle.addEventListener("dragstart", (event) => {
    stop(event);
    if (typeof event.preventDefault === "function") {
      event.preventDefault();
    }
  });
  toggle.addEventListener("dblclick", (event) => {
    stop(event);
    if (typeof event.preventDefault === "function") {
      event.preventDefault();
    }
  });
  toggle.addEventListener("click", (event) => {
    stop(event);
    const detail = event && typeof event.detail === "number" ? event.detail : 1;
    if (detail > 1) {
      return;
    }
    fire(event);
  });
  toggle.addEventListener("keydown", (event) => {
    const key = event && event.key;
    if (key !== "Enter" && key !== " " && key !== "Space" && key !== "Spacebar") {
      return;
    }
    stop(event);
    if (typeof event.preventDefault === "function") {
      event.preventDefault();
    }
    if (event.repeat) {
      return;
    }
    fire(event);
  });
  return toggle;
}

/**
 * Add the preview affordances to one already-drawn `.node.subgraph` group.
 * The caller may pass `onToggle(event)`; it is invoked only for activation of
 * the new toggle (click, Enter or Space), never for pointer drags or
 * double-clicks. Collapsed subgraphs keep the exact existing title layout.
 */
export function appendSubgraphView(group, module, { onToggle } = {}) {
  if (!group || !module || typeof module !== "object") {
    return;
  }
  const doc = group.ownerDocument || (typeof document !== "undefined" ? document : null);
  if (!doc) {
    return;
  }
  const expanded = Boolean(module.preview);
  if (group.classList && typeof group.classList.toggle === "function") {
    group.classList.toggle("sg-expanded", expanded);
  }
  if (expanded) {
    const previewEl = buildPreview(doc, group, module, module.preview);
    const firstTitle = group.querySelector(".node-eyebrow") || group.querySelector(".node-name");
    if (firstTitle && typeof group.insertBefore === "function") {
      group.insertBefore(previewEl, firstTitle);
    } else {
      group.appendChild(previewEl);
    }
    moveExistingTitles(group, module);
    fitExpandedHeader(doc, group, module, previewEl);
  }
  group.appendChild(buildToggle(doc, module, expanded, onToggle));
}
