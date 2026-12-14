/**
 * DOM-free parsing of the JSON paths the server reports for document issues.
 *
 * A document error names the JSON location that caused it: a variable body or
 * one of its shape axes, a module node, a module port, or a variable inside a
 * nested subgraph. The editor turns each of those into a scope path plus a
 * selectable node so a click can jump to it. Anything that is not a document
 * location (a filesystem path from a save failure, `version`, an unknown
 * top-level field) resolves to null and stays text-only.
 */

/**
 * Resolve one server JSON path into the scope that owns it plus a selectable
 * node. Handles `variables.<name>.shape[1]`, `modules.<name>`,
 * `modules.<name>.inputs[0]`, `modules.<name>.variables.<name>`, and nested
 * `modules.<a>.modules.<b>...`. Returns null for anything else.
 */
export function resolveErrorPath(path) {
  if (typeof path !== "string" || path === "") {
    return null;
  }
  const tokens = path.split(".").map((token) => token.split("[")[0]);
  if (tokens.some((token) => token === "")) {
    return null;
  }
  let scope = [];
  let index = 0;
  while (index < tokens.length) {
    const kind = tokens[index];
    const name = tokens[index + 1];
    if (name === undefined) {
      return null;
    }
    if (kind === "variables") {
      return { kind: "variable", scope, name };
    }
    if (kind !== "modules") {
      return null;
    }
    const next = tokens[index + 2];
    if (next === undefined) {
      return { kind: "module", scope, name };
    }
    if (next === "modules") {
      scope = [...scope, name];
      index += 2;
      continue;
    }
    if (next === "variables") {
      const variable = tokens[index + 3];
      if (variable === undefined) {
        return null;
      }
      return { kind: "variable", scope: [...scope, name], name: variable };
    }
    // A field, port, or list index belongs to the module that owns it.
    return { kind: "module", scope, name };
  }
  return null;
}
