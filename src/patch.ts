// Reads the file: the data on the first line, then one JSON Patch (RFC 6902)
// per update.
//
//   {"tasks":{}}                                     the data
//   [{"op":"add","path":"/tasks/t1","value":{…}}]    an update
//
// - An update line is one transaction: its ops are applied all or nothing.
// - The state is the fold of the lines. An update appends one line, so a crash
//   can only damage the last line, and replay() drops a damaged last line.
// - Only what db.update writes is read: "add", "remove" and "replace", on
//   numeric indices and below the root.

import { type Container, isContainer, isIndex, unescape } from "./pointer.ts";

function isObject(value: unknown): value is Record<string, unknown> {
  return isContainer(value) && !Array.isArray(value);
}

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

function applyOp(doc: unknown, op: unknown): void {
  if (!isObject(op)) {
    throw new Error("an operation must be an object");
  }
  const name = op["op"];
  if (name !== "add" && name !== "remove" && name !== "replace") {
    throw new Error(`unknown op ${show(name)}`);
  }
  const value = op["value"];
  if (name !== "remove" && value === undefined) throw new Error('missing "value"');

  const path = tokens(op["path"]);
  // db.update never writes one
  if (path.length === 0) throw new Error("the whole document cannot be changed");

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
}

/**
 * Applies operations in order, changing `doc` in place. Throws on the first
 * operation that fails, naming it: `doc` is then half-changed.
 */
export function applyPatch(doc: unknown, ops: readonly unknown[]): void {
  ops.forEach((op, i) => {
    try {
      applyOp(doc, op);
    } catch (e) {
      throw new Error(`ops[${i}] ${show(op, 120)}: ${(e as Error).message}`, { cause: e });
    }
  });
}

/** The data is always an object: { posts: [] }, never an array or a value */
export function assertData(data: unknown, what = "the data"): void {
  if (!isObject(data)) {
    const got = Array.isArray(data) ? "an array" : show(data);
    throw new TypeError(
      `${what} must be an object, e.g. { posts: [] }, got ${got}. Put a list in a key: { items: [...] }`,
    );
  }
}

// The first line: the data
function parseData(text: string): unknown {
  const data: unknown = JSON.parse(text);
  assertData(data);
  return data;
}

// The other lines: one update each
function parseLine(text: string): unknown[] {
  const ops: unknown = JSON.parse(text);
  if (!Array.isArray(ops)) throw new Error("not a JSON array");
  return ops;
}

interface Replayed {
  doc: unknown;
  /** Offset after the last good line, and whether that line lacks its "\n" */
  end: number;
  unterminated: boolean;
  /** Bytes of the first line */
  snapshotBytes: number;
}

// The state that the content of a file gives, or undefined if it has no line.
// Throws "line N: reason" if the content is not a valid log.
export function replay(buf: Buffer): Replayed | undefined {
  let doc: unknown = undefined;
  let lines = 0;
  let pos = 0;
  let end = 0;
  let unterminated = false;
  let snapshotBytes = 0;

  for (let n = 1; pos < buf.length; n++) {
    const nl = buf.indexOf(10, pos);
    const next = nl === -1 ? buf.length : nl + 1;
    const text = buf.toString("utf8", pos, nl === -1 ? buf.length : nl);
    pos = next;

    if (text.trim() === "") {
      if (nl !== -1) end = next;
      continue;
    }

    const bad = (e: unknown): Error =>
      new Error(`line ${n}: ${(e as Error).message}`, { cause: e });
    let parsed: unknown;
    try {
      parsed = lines === 0 ? parseData(text) : parseLine(text);
    } catch (e) {
      // An invalid last line with no "\n" is a write cut short by a crash:
      // it was never acknowledged, drop it
      if (nl === -1 && lines > 0) break;
      throw bad(e);
    }
    try {
      if (lines === 0) doc = parsed;
      else applyPatch(doc, parsed as unknown[]);
    } catch (e) {
      throw bad(e);
    }

    lines++;
    if (lines === 1) snapshotBytes = next;
    end = next;
    unterminated = nl === -1;
  }

  return lines === 0 ? undefined : { doc, end, unterminated, snapshotBytes };
}
