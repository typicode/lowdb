// Disposable and Symbol.dispose, for projects that use the package without
// them in their own "lib"
/// <reference lib="esnext.disposable" preserve="true" />
import path from "node:path";

import { record } from "./draft.ts";
import { Log } from "./log.ts";
import { applyPatch } from "./patch.ts";
import { readonly } from "./readonly.ts";

// File format: the data on the first line, then one JSON Patch (RFC 6902) per
// update.
//
//   {"tasks":{}}                                     the data
//   [{"op":"add","path":"/tasks/t1","value":{…}}]    an update
//
// - An update line is one transaction: its ops are applied all or nothing.
// - The state is the fold of the lines. An update appends one line, so a crash
//   can only damage the last line, and open() drops a damaged last line.
// - Compaction replaces the file with a single line: the data. It
//   happens when the log outgrows the state, and at close.

/** Standard Schema (https://standardschema.dev): zod, valibot, arktype… */
export interface Schema<T = unknown> {
  readonly "~standard": {
    readonly validate: (value: unknown) => SchemaResult<T> | Promise<SchemaResult<T>>;
  };
}

type SchemaResult<T> =
  | { readonly value: T; readonly issues?: undefined }
  | {
      readonly issues: ReadonlyArray<{
        readonly message: string;
        readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>;
      }>;
    };

export interface Options<T> {
  /** The data to create the file with, when it does not exist */
  init: T;
  /** Validates the whole state at open and before every update is written */
  schema?: Schema<T>;
}

export type DeepReadonly<T> = T extends (infer U)[]
  ? ReadonlyArray<DeepReadonly<U>>
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

// Below this many bytes of updates, compacting is not worth an fsync + rename
const COMPACT_MIN_BYTES = 1024 * 1024;

// As a file name: keep everything in memory and write no file
const MEMORY = ":memory:";

// The dbs that hold a file
const live = new Set<{ close: () => void }>();

// A process that ends without close() leaves its files as they would be after
// it. Not run when the process is killed: the file is then still a valid log.
process.on("exit", () => {
  for (const db of live) {
    try {
      db.close();
    } catch {
      // Nothing to lose: every line is already written
    }
  }
});

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// One line of the file. `ops` holds the JSON text of each operation.
function fileLine(ops: string[]): string {
  return `[${ops.join(",")}]\n`;
}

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
function replay(buf: Buffer): Replayed | undefined {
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

    const bad = (e: unknown): Error => new Error(`line ${n}: ${message(e)}`, { cause: e });
    let parsed: unknown;
    try {
      // The first line is the data, the others are patches
      parsed = lines === 0 ? JSON.parse(text) : parseLine(text);
    } catch (e) {
      // An invalid last line with no "\n" is a write cut short by a crash:
      // it was never acknowledged, drop it
      if (nl === -1 && lines > 0) break;
      throw bad(e);
    }
    try {
      doc = lines === 0 ? parsed : applyPatch(doc, parsed as unknown[]);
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

export class Db<T = unknown> implements Disposable {
  // Where the lines go: nowhere for a db in memory
  #log: Log | undefined;
  #name: string;
  #schema: Schema<T> | undefined;
  // Log size before retrying a compaction that failed
  #compactAfter = 0;

  #data: unknown = undefined;
  #closed = false;
  // Inside the function given to update()
  #updating = false;

  /** Use `open(file, { init, schema })` */
  constructor(file: string, options: Options<T>) {
    const memory = file === MEMORY;
    this.#name = memory ? file : path.resolve(file);

    // The file is a log, not a JSON document: do not let it be named like one
    if (!memory && path.extname(file).toLowerCase() !== ".jsonl") {
      throw new TypeError(
        `lowdb: the file name must end with .jsonl, got ${JSON.stringify(
          path.basename(file),
        )}. To start from an existing JSON file: open('db.jsonl', { init: JSON.parse(readFileSync('db.json', 'utf8')) })`,
      );
    }
    if (typeof options !== "object" || options === null || !("init" in options)) {
      throw new TypeError(
        "lowdb: open(file, { init }) needs init, the data to create the file with, e.g. open('db.jsonl', { init: { posts: [] } })",
      );
    }
    this.#schema = options.schema;

    this.#log = memory ? undefined : new Log(this.#name);
    try {
      if (!this.#load()) this.#create(options.init);
    } catch (e) {
      this.#log?.close();
      throw e;
    }
    if (this.#log) live.add(this);
    this.#maybeCompact();
  }

  /**
   * Current state, read-only: read it like any object, change it with `update`
   * only. Changing it directly throws. It is live: a value read
   * from it before a change shows the state after it.
   */
  get data(): DeepReadonly<T> {
    return readonly(this.#data) as DeepReadonly<T>;
  }

  /**
   * Changes the state with ordinary JavaScript: `fn` receives a draft of
   * `data` and changes it like any object. The changes are appended to the
   * file as one line. All or nothing: if `fn` throws, or the result does not
   * match the schema, it throws and neither the file nor `data` changes.
   * When it returns, the line is written. `fn` must be synchronous.
   *
   * @example
   * db.update((draft) => {
   *   draft.tasks.t1.status = 'done'
   *   draft.log.push('t1 done')
   * })
   */
  update(fn: (draft: T) => void): void {
    this.#assertOpen();
    if (typeof fn !== "function") {
      throw new TypeError(
        "lowdb: update(fn) expects a function, e.g. db.update((draft) => { draft.key = 1 })",
      );
    }

    const recording = record(this.#data as T);
    const ops = recording.ops;
    this.#updating = true;
    try {
      const result: unknown = fn(recording.draft);
      if (result instanceof Promise) {
        throw new TypeError(
          "lowdb: update(fn) expects a synchronous function: do the async work first, then call db.update",
        );
      }
      if (ops.length === 0) return;
      this.#validate(this.#data, "update rejected, the result does not match the schema");
      this.#log?.append(fileLine(ops));
    } catch (e) {
      // Not written: put memory back as it was
      recording.rollback();
      throw e;
    } finally {
      recording.end();
      this.#updating = false;
    }

    this.#maybeCompact();
  }

  /**
   * Rewrites the file as a single snapshot line. Happens automatically, so
   * there is normally no need to call it. Drops the history of updates.
   */
  compact(): void {
    this.#assertOpen();
    this.#snapshot();
  }

  /**
   * Releases the file. Every line is already written, so forgetting it loses
   * no data. If the file holds updates, it is first rewritten as a single
   * line holding the state, so a closed file
   * shows the data and nothing else. Called when the process exits, unless
   * it is killed.
   */
  close(): void {
    const log = this.#log;
    if (!this.#isClosed) {
      this.#assertOpen();
      if (log && log.size > log.snapshotBytes) {
        try {
          this.#snapshot();
        } catch {
          // The log is valid as it is: tidying it up is not worth an error
        }
      }
    }
    this.#closed = true;
    live.delete(this);
    log?.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  // Closed by close(), or because the file can no longer be trusted
  get #isClosed(): boolean {
    return this.#closed || this.#log?.closed === true;
  }

  #assertOpen(): void {
    if (this.#updating) {
      throw new Error(
        "lowdb: the db cannot be changed, compacted or closed inside db.update(…): change the draft instead",
      );
    }
    if (this.#isClosed) {
      throw new Error(
        `lowdb: ${
          this.#name
        } is closed. If it was opened with \`using db = open(…)\`, it was closed at the end of that block (or of the module); use \`const db = open(…)\` for a db that lives as long as the process.`,
      );
    }
  }

  #validate(data: unknown, context: string): void {
    if (this.#schema === undefined) return;
    const result = this.#schema["~standard"].validate(data);
    if (result instanceof Promise) {
      throw new TypeError("lowdb: schema must validate synchronously");
    }
    if (result.issues === undefined) return;
    const issues = result.issues.map((issue) => {
      const keys = (issue.path ?? []).map((s) => String(typeof s === "object" ? s.key : s));
      return `${keys.length ? `/${keys.join("/")}: ` : ""}${issue.message}`;
    });
    throw new Error(`lowdb: ${context}: ${issues.join("; ")}`);
  }

  // Reads and replays the file. Returns false if there is nothing to load.
  #load(): boolean {
    const log = this.#log;
    const buf = log?.read();
    if (log === undefined || buf === undefined) return false;

    let replayed;
    try {
      replayed = replay(buf);
    } catch (e) {
      throw new Error(
        `lowdb: ${this.#name} is corrupt at ${message(
          e,
        )}. Nothing was changed; fix or remove that line by hand.`,
        { cause: e },
      );
    }
    if (replayed === undefined) return false;

    this.#validate(replayed.doc, `${this.#name} does not match the schema`);
    this.#data = replayed.doc;
    log.resume(replayed.end, replayed.snapshotBytes, replayed.unterminated);
    return true;
  }

  #create(init: T): void {
    let data: unknown;
    try {
      data = JSON.parse(JSON.stringify(init));
    } catch (e) {
      throw new TypeError(`lowdb: init is not JSON-serializable: ${message(e)}`, { cause: e });
    }
    this.#validate(data, "init does not match the schema");
    this.#data = data;
    this.#snapshot();
  }

  #maybeCompact(): void {
    const log = this.#log;
    if (log === undefined) return;
    const logBytes = log.size - log.snapshotBytes;
    const threshold = Math.max(log.snapshotBytes, COMPACT_MIN_BYTES, this.#compactAfter);
    if (logBytes <= threshold) return;
    try {
      this.#snapshot();
    } catch {
      // The update is already safely in the log: a failed compaction is not an
      // error, try again once the log has doubled
      this.#compactAfter = logBytes * 2;
    }
  }

  // Replaces the file with a single line: the current data
  #snapshot(): void {
    const log = this.#log;
    if (log === undefined) return;
    log.replace(`${JSON.stringify(this.#data)}\n`);
    this.#compactAfter = 0;
  }
}

/**
 * Opens a JSONL database, creating it with `init` if the file does not exist,
 * and checking it with `schema` (optional).
 * Synchronous. One process, and one open() per file. The file name must end
 * with `.jsonl`. Pass ':memory:' instead of a file name to write no file, in
 * tests for instance: everything else behaves the same.
 *
 * @example
 * const db = open('db.jsonl', { init: { posts: [] } })
 * db.update((draft) => {
 *   draft.posts.push({ title: 'Write docs' })
 * })
 * db.data.posts[0].title // 'Write docs'
 */
export function open<T>(file: string, options: Options<T>): Db<T> {
  return new Db(file, options);
}
