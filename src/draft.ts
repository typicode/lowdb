// A draft is a view of the state that is changed like any object. Every
// change is applied to the state at once, in place, and recorded twice: as a
// JSON Patch operation, for the file, and as its inverse, to undo it.
//
// A value put in the state is a copy, made by a JSON round trip. So the state
// is exactly what replaying the operations gives, it shares nothing with the
// caller's objects, and no object is in the state twice.

import { type Container, escape, isContainer, isIndex } from "./pointer.ts";
import { readonly } from "./readonly.ts";

interface Node {
  target: Container;
  proxy: object;
  parent: Node | null;
  // Key in the parent when last read: the index of an array item can change
  key: string;
}

export interface Recording<T> {
  draft: T;
  /** JSON text of every operation so far, in order */
  ops: string[];
  /** Undoes every change, putting the state back as it was */
  rollback(): void;
  /** Makes the draft refuse any further change */
  end(): void;
}

function fail(reason: string): never {
  throw new TypeError(`lowdb: ${reason}`);
}

function toJSON(value: unknown): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch (e) {
    fail(`the value is not JSON-serializable: ${(e as Error).message}`);
  }
  if (json === undefined) {
    fail("undefined is not JSON: use `delete` to remove a key, or null");
  }
  return json;
}

/** JSON text of an operation; `json` is the JSON text of its value */
export function op(name: "add" | "remove" | "replace", path: string, json?: string): string {
  const value = json === undefined ? "" : `,"value":${json}`;
  return `{"op":"${name}","path":${JSON.stringify(path)}${value}}`;
}

// splice(start, deleteCount, ...items) arguments, as the language reads them
function spliceArgs(length: number, args: unknown[]): [number, number] {
  const int = (x: unknown): number => Math.trunc(Number(x)) || 0;
  const rel = int(args[0]);
  const start = rel < 0 ? Math.max(length + rel, 0) : Math.min(rel, length);
  const rest = length - start;
  if (args.length === 0) return [start, 0];
  if (args.length === 1) return [start, rest];
  return [start, Math.min(Math.max(int(args[1]), 0), rest)];
}

/** Returns a draft of `root`. Changes made through it are applied to `root`. */
export function record<T>(root: Container): Recording<T> {
  const ops: string[] = [];
  // Inverse of every change, in order
  const journal: (() => void)[] = [];
  const nodes = new Map<object, Node>();
  let ended = false;

  function nodeOf(target: Container, parent: Node | null, key: string): Node {
    let node = nodes.get(target);
    if (node === undefined) {
      node = { target, parent, key, proxy: new Proxy(target, handler) };
      nodes.set(target, node);
    }
    node.key = key;
    return node;
  }

  // JSON Pointer of a node, found by walking up. Every change goes through
  // here: it throws once the update is over, or if the node is no longer where
  // it was read, so an operation never gets a wrong path.
  function pathOf(node: Node): string {
    if (ended) {
      fail("a draft cannot be changed after its db.update(…) has returned");
    }
    let path = "";
    for (let n = node; n.parent !== null; n = n.parent) {
      const siblings = n.parent.target;
      // An array item may have moved: look for it
      if (Array.isArray(siblings) && siblings[Number(n.key)] !== n.target) {
        n.key = String(siblings.indexOf(n.target));
      }
      const there =
        Object.hasOwn(siblings, n.key) && (siblings as Record<string, unknown>)[n.key] === n.target;
      if (!there) {
        fail(
          "this value was removed or replaced earlier in this update; read it again from the draft",
        );
      }
      path = `/${escape(n.key)}${path}`;
    }
    return path;
  }

  function splice(node: Node, args: unknown[]): unknown[] {
    const arr = node.target as unknown[];
    const path = pathOf(node);
    const [start, count] = spliceArgs(arr.length, args);
    const jsons = args.slice(2).map(toJSON);
    // From the last one: replaying a removal then moves nothing it will remove
    for (let i = start + count - 1; i >= start; i--) ops.push(op("remove", `${path}/${i}`));
    jsons.forEach((json, i) => ops.push(op("add", `${path}/${start + i}`, json)));
    const items = jsons.map((json) => JSON.parse(json) as unknown);
    const removed = arr.splice(start, count, ...items);
    journal.push(() => arr.splice(start, items.length, ...removed));
    // Copies: the removed values go back in the state if the update fails
    return removed.length === 0 ? [] : structuredClone(removed);
  }

  // Too many moves to record one by one: the whole array is written again
  function reorder(node: Node, apply: (arr: unknown[]) => void): object {
    const arr = node.target as unknown[];
    const path = pathOf(node);
    const before = arr.slice();
    apply(arr);
    // A sort or reverse that leaves the array as it was changes nothing:
    // there is no change to append, so no line is written. sort() and
    // reverse() only reorder, so comparing by reference is exact.
    if (before.length === arr.length && before.every((value, i) => value === arr[i])) {
      return node.proxy;
    }
    journal.push(() => before.forEach((value, i) => (arr[i] = value)));
    ops.push(op("replace", path, JSON.stringify(arr)));
    return node.proxy;
  }

  const methods: Record<string, (node: Node, args: unknown[]) => unknown> = {
    splice,
    push: (node, items) => {
      splice(node, [Infinity, 0, ...items]);
      return node.target.length;
    },
    unshift: (node, items) => {
      splice(node, [0, 0, ...items]);
      return node.target.length;
    },
    pop: (node) => splice(node, [-1, 1])[0],
    shift: (node) => splice(node, [0, 1])[0],
    reverse: (node) => reorder(node, (arr) => arr.reverse()),
    sort: (node, [compare]) => {
      const fn = compare as ((a: unknown, b: unknown) => number) | undefined;
      // The function compares, it does not change: it gets read-only values
      return reorder(node, (arr) => arr.sort(fn && ((a, b) => fn(readonly(a), readonly(b)))));
    },
  };

  const refuse = (): never => fail("only JSON values can be put in the db");

  const handler: ProxyHandler<Container> = {
    get(target, key) {
      if (typeof key === "string") {
        if (Object.hasOwn(target, key)) {
          const value = (target as Record<string, unknown>)[key];
          return isContainer(value) ? nodeOf(value, nodes.get(target) as Node, key).proxy : value;
        }
        if (Array.isArray(target) && Object.hasOwn(methods, key)) {
          const node = nodes.get(target) as Node;
          return (...args: unknown[]) => methods[key]?.(node, args);
        }
      }
      // Inherited: a method, not a value of the state
      return Reflect.get(target, key) as unknown;
    },

    // Without this, a descriptor would hand out the value itself
    getOwnPropertyDescriptor(target, key) {
      const desc = Reflect.getOwnPropertyDescriptor(target, key);
      if (desc !== undefined && isContainer(desc.value) && typeof key === "string") {
        desc.value = nodeOf(desc.value, nodes.get(target) as Node, key).proxy;
      }
      return desc;
    },

    set(target, key, value) {
      const node = nodes.get(target) as Node;
      if (typeof key === "symbol" || key === "__proto__") return refuse();
      if (Array.isArray(target)) {
        if (key === "length") {
          if (!Number.isInteger(value) || value < 0 || value > target.length) {
            fail(`an array of length ${target.length} cannot get length ${String(value)}`);
          }
          splice(node, [value]);
          return true;
        }
        if (!isIndex(key) || Number(key) > target.length) {
          fail(`index ${key} cannot be set on an array of length ${target.length}`);
        }
        if (Number(key) === target.length) {
          splice(node, [Infinity, 0, value]);
          return true;
        }
      }
      const obj = target as Record<string, unknown>;
      const path = pathOf(node);
      const json = toJSON(value);
      const existed = Object.hasOwn(obj, key);
      const previous = obj[key];
      ops.push(op(existed ? "replace" : "add", `${path}/${escape(key)}`, json));
      obj[key] = JSON.parse(json);
      journal.push(() => {
        if (existed) obj[key] = previous;
        else delete obj[key];
      });
      return true;
    },

    deleteProperty(target, key) {
      if (Array.isArray(target)) {
        fail("`delete` leaves a hole in an array: use splice(index, 1)");
      }
      if (typeof key === "symbol" || !Object.hasOwn(target, key)) return true;
      const path = pathOf(nodes.get(target) as Node);
      const previous = target[key];
      ops.push(op("remove", `${path}/${escape(key)}`));
      delete target[key];
      journal.push(() => {
        target[key] = previous;
      });
      return true;
    },

    defineProperty: refuse,
    setPrototypeOf: refuse,
    preventExtensions: refuse,
  };

  return {
    draft: nodeOf(root, null, "").proxy as T,
    ops,
    rollback() {
      for (let undo = journal.pop(); undo; undo = journal.pop()) undo();
    },
    end() {
      ended = true;
    },
  };
}
