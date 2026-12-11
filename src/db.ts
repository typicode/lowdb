// Disposable and Symbol.dispose, for projects that use the package without
// them in their own "lib"
/// <reference lib="esnext.disposable" preserve="true" />
import path from "node:path";
import { types } from "node:util";

import { record } from "./draft.ts";
import { Log } from "./log.ts";
import { assertData, replay } from "./patch.ts";
import type { Container } from "./pointer.ts";
import { type DeepReadonly, readonly } from "./readonly.ts";

// The db: draft.ts writes the lines of the file, patch.ts reads them, log.ts
// holds the file. Compaction replaces the file with a single line, the data,
// when the log outgrows it and at close.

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

export class Db<T = unknown> implements Disposable {
  // Where the lines go: nowhere for a db in memory
  #log: Log | undefined;
  #name: string;
  // Log size before retrying a compaction that failed
  #compactAfter = 0;

  #data: unknown = undefined;
  #closed = false;
  // Inside the function given to update()
  #updating = false;

  /** Use `open(file, init)` */
  constructor(file: string, init: T) {
    const memory = file === MEMORY;

    // The file is a log, not a JSON document: do not let it be named like one
    if (!memory && path.extname(file).toLowerCase() !== ".jsonl") {
      throw new TypeError(
        `lowdb: the file name must end with .jsonl, got ${JSON.stringify(
          path.basename(file),
        )}. To start from an existing JSON file: open('db.jsonl', JSON.parse(readFileSync('db.json', 'utf8')))`,
      );
    }

    this.#log = memory ? undefined : new Log(path.resolve(file));
    // One name in every message: the file as it is on disk
    this.#name = this.#log?.file ?? file;
    try {
      if (!this.#load()) this.#create(init);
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
   * file as one line. All or nothing: if `fn` throws, neither the file nor
   * `data` changes.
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

    const recording = record<T>(this.#data as Container);
    const ops = recording.ops;
    this.#updating = true;
    try {
      const result: unknown = fn(recording.draft);
      if (types.isPromise(result)) {
        // What it does after an await fails on the dead draft: this error says it all
        result.catch(() => undefined);
        throw new TypeError(
          "lowdb: update(fn) expects a synchronous function: do the async work first, then call db.update",
        );
      }
      if (ops.length === 0) return;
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
        "lowdb: the db cannot be changed or closed inside db.update(…): change the draft instead",
      );
    }
    if (this.#closed) {
      throw new Error(
        `lowdb: ${
          this.#name
        } is closed. If it was opened with \`using db = open(…)\`, it was closed at the end of that block (or of the module); use \`const db = open(…)\` for a db that lives as long as the process.`,
      );
    }
    if (this.#log?.closed) {
      throw new Error(
        `lowdb: ${this.#name} was released after a write error left it in an unknown state. Open it again to reload it.`,
      );
    }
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

    this.#data = replayed.doc;
    log.resume(replayed.end, replayed.snapshotBytes, replayed.unterminated);
    return true;
  }

  #create(init: T): void {
    let data: unknown;
    try {
      const json = JSON.stringify(init);
      // Missing: reported below, as data that is not an object
      data = json === undefined ? undefined : JSON.parse(json);
    } catch (e) {
      throw new TypeError(`lowdb: init is not JSON: ${message(e)}`, { cause: e });
    }
    // Never write a file that open() would refuse
    assertData(data, "lowdb: init");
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
 * Opens a JSONL database, creating it with `init` if the file does not exist.
 * The data is an object. Synchronous. One process, and one open() per file. The file name must end
 * with `.jsonl`. Pass ':memory:' instead of a file name to write no file, in
 * tests for instance: everything else behaves the same.
 *
 * @example
 * type Data = { posts: { title: string }[] }
 * const db = open<Data>('db.jsonl', { posts: [] })
 * db.update((draft) => {
 *   draft.posts.push({ title: 'Write docs' })
 * })
 * db.data.posts[0].title // 'Write docs'
 */
export function open<T extends object & { [Symbol.iterator]?: never }>(
  file: string,
  init: T,
): Db<T> {
  return new Db(file, init);
}
