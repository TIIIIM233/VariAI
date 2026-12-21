/**
 * Shared data:URL loader for the routing.mjs white-box probes.
 *
 * The four routing white-box tests load an in-memory copy of routing.mjs so
 * they can reach unexported helpers without widening the public module
 * interface. A data:URL module cannot resolve relative specifiers, so the
 * product gaining `import ... from "./net-geometry.mjs"` (or any other
 * net-*.mjs) would break every one of those probes. This helper rewrites only
 * relative module specifiers to the absolute URL of the real file, resolved
 * against routing.mjs; the probe source and its behavior stay identical.
 *
 * Synthetic source only: never reads examples/model.json or any user model.
 */
import { readFileSync } from "node:fs";

const ROUTING_URL = new URL("../../src/vari_ai/app/static/routing.mjs", import.meta.url);
export const ROUTING_SOURCE = readFileSync(ROUTING_URL, "utf8");

const RELATIVE_SPECIFIER = /(\bfrom\s*|\bimport\s*\(?\s*)(["'])(\.[^"'\r\n]*)\2/g;

/** Rewrite `./x.mjs` / `../x.mjs` module specifiers to their absolute URL. */
function resolveRelativeImports(source) {
  return source.replace(RELATIVE_SPECIFIER, (match, prefix, quote, specifier) =>
    `${prefix}${quote}${new URL(specifier, ROUTING_URL).href}${quote}`);
}

/** Import routing source (or a probe variant) as a data:URL module twin. */
export async function importRoutingTwin(source) {
  const resolved = resolveRelativeImports(source);
  return import(`data:text/javascript;base64,${Buffer.from(resolved, "utf8").toString("base64")}`);
}
