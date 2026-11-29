// Replays the operations of a line of the file: the JSON Patch (RFC 6902)
// operations that db.update writes, "add", "remove" and "replace". The
// document is changed in place.

import { type Container, isContainer, isIndex, unescape } from "./pointer.ts";

function show(value: unknown, max = 80): string {
  const str = value === undefined ? "undefined" : JSON.stringify(value);
  return str.length > max ? `${str.slice(0, max)}…` : str;
}

function tokens(pointer: unknown): string[] {
  if (pointer === "") return [];
  if (typeof pointer !== "string" || !pointer.startsWith("/")) {
    throw new Error(`"path" must be a JSON Pointer, got ${show(pointer)}`);
  }
  return pointer
    .slice(1)
    .split("/")
    .map((raw) => {
      const token = unescape(raw);
      if (token === "__proto__") throw new Error('"__proto__" is not allowed in "path"');
      return token;
    });
}

// Index of an array item. With `end`, the index after the last item is valid.
function index(arr: unknown[], token: string, end: boolean): number {
  if (token === "-" && end) return arr.length;
  if (!isIndex(token)) throw new Error(`${show(token)} is not a valid array index`);
  const i = Number(token);
  if (i > (end ? arr.length : arr.length - 1)) {
    throw new Error(`index ${i} is out of bounds (length ${arr.length})`);
  }
  return i;
}

function assertHas(obj: Record<string, unknown>, key: string): void {
  if (!Object.hasOwn(obj, key)) throw new Error(`key ${show(key)} does not exist`);
}

// The container that holds the last token of `path` (non-empty)
function parentOf(doc: unknown, path: string[]): Container {
  let node = doc;
  for (let depth = 0; ; depth++) {
    if (!isContainer(node)) {
      throw new Error("the path goes through a value that is not an object or array");
    }
    if (depth === path.length - 1) return node;
    const key = path[depth] as string;
    if (Array.isArray(node)) {
      node = node[index(node, key, false)];
    } else {
      assertHas(node, key);
      node = node[key];
    }
  }
}

// Returns the document: a new one if the operation replaces the root
function applyOp(doc: unknown, op: unknown): unknown {
  if (!isContainer(op) || Array.isArray(op)) {
    throw new Error("an operation must be an object");
  }
  const name = op["op"];
  if (name !== "add" && name !== "remove" && name !== "replace") {
    throw new Error(`unknown op ${show(name)}`);
  }
  const value = op["value"];
  if (name !== "remove" && value === undefined) throw new Error('missing "value"');

  const path = tokens(op["path"]);
  if (path.length === 0) {
    if (name === "remove") throw new Error("the whole document cannot be removed");
    return value;
  }

  const parent = parentOf(doc, path);
  const key = path.at(-1) as string;
  if (Array.isArray(parent)) {
    const i = index(parent, key, name === "add");
    if (name === "add") parent.splice(i, 0, value);
    else if (name === "remove") parent.splice(i, 1);
    else parent[i] = value;
  } else {
    if (name !== "add") assertHas(parent, key);
    if (name === "remove") delete parent[key];
    else parent[key] = value;
  }
  return doc;
}

/**
 * Applies operations in order, changing `doc` in place, and returns the
 * document (a new one if an operation replaces the root). Throws on the first
 * operation that fails, naming it: `doc` is then half-changed.
 */
export function applyPatch(doc: unknown, ops: readonly unknown[]): unknown {
  let next = doc;
  ops.forEach((op, i) => {
    try {
      next = applyOp(next, op);
    } catch (e) {
      throw new Error(`ops[${i}] ${show(op, 120)}: ${(e as Error).message}`, { cause: e });
    }
  });
  return next;
}
