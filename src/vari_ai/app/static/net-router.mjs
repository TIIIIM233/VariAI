/** Per-paint wire occupancy. A whole view is one namespace: names are the
 * resolved variable keys from edgeSpecs, not module/port labels. */
import { netBounds, netConflict, netProfile } from "./net-geometry.mjs";

function entry(route, index) {
  const profile = netProfile(route.segments);
  return { route, index, profile, box: netBounds(profile), name: route.variable.name };
}

// Use the same 2px broad phase for quick previews and settled paths. The
// narrow phase checks actual rounded geometry, not a sampling of line midpoints.
function nearby(a, b, pad = 2) {
  return a.left <= b.right + pad && a.right >= b.left - pad
    && a.top <= b.bottom + pad && a.bottom >= b.top - pad;
}

function conflict(wire, occupied) {
  for (const other of occupied) {
    if (wire.name === other.name || !nearby(wire.box, other.box)) continue;
    const hit = netConflict(wire.profile, other.profile);
    if (hit) return { other, hit };
  }
  return null;
}

// Preserve ordering and identity of unaffected routes. Only a complete,
// validated replacement may claim a track. A failed branch retains its edit
// anchors, not a drawable path. No time-based decisions or global retries.
export function assignTracks(routes, repair, terminals) {
  const result = routes.map(route => {
    if (!route.netIssue) return route;
    const { netIssue, ...clean } = route;
    return clean;
  });
  const groups = new Map();
  const order = [];
  for (const [i, route] of result.entries()) {
    if (route.fixed) { order.push(i); continue; }
    const key = route.variable.name;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  }
  for (const group of groups.values()) order.push(...group);

  const occupied = [];
  const reserves = [];
  if (terminals) {
    // In placement order so a stale reservation (rerouted or failed)
    // cannot block a later branch once its turn has passed.
    for (const index of order) {
      const route = result[index];
      if (route.fixed) continue;
      for (const seg of terminals(route)) {
        reserves.push(entry({ ...route, fixed: true, segments: [seg] }, index));
      }
    }
  }
  let attempts = Math.min(256, 2 * result.length);
  function move(wire, others) {
    if (!repair || wire.route.fixed || attempts-- <= 0) return null;
    const local = others.filter(o => o.name !== wire.name && nearby(wire.box, o.box, 48));
    // Check every candidate against all placed networks, including those
    // outside the original bounding box that a detour may have reached.
    for (const segments of repair(wire.route, local.map(o => o.route))) {
      const next = entry({ ...wire.route, segments }, wire.index);
      if (!conflict(next, others)) return next;
    }
    return null;
  }

  let future = 0;
  for (const i of order) {
    const current = entry(result[i], i);
    while (reserves[future]?.index === i) future++;
    const claims = current.route.fixed || future === reserves.length
      ? occupied : occupied.concat(reserves.slice(future));
    const clash = conflict(current, claims);
    if (!clash) { occupied.push(current); continue; }
    const { other, hit } = clash;
    let placed = move(current, claims);
    if (!placed && repair && !current.route.fixed && !other.route.fixed) {
      // Rip up a single blocking branch transactionally. Never evict a
      // valid path unless both branches can be placed together.
      const rest = claims.filter(o => o !== other);
      if (!conflict(current, rest)) {
        const shifted = move(other, [...rest, current]);
        if (shifted) {
          occupied[occupied.indexOf(other)] = shifted;
          result[shifted.index] = shifted.route;
          placed = current;
        }
      }
    }
    // Two physically coincident ports cannot both win. If only a future
    // reservation objects, keep this legal branch and flag the later one.
    if (!placed && claims !== occupied && !conflict(current, occupied)) {
      placed = current;
    }
    if (placed) {
      result[i] = placed.route;
      occupied.push(placed);
    } else {
      const kind = current.route.fixed ? "fixed" : repair ? "blocked" : "pending";
      result[i] = { ...current.route, netIssue: { kind, other: other.name, x: hit.x, y: hit.y } };
    }
  }
  return result;
}
