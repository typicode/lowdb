/// <reference lib="esnext.disposable" />
import {
  closeSync,
  fstatSync,
  fsync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeSync,
} from 'node:fs'
import path from 'node:path'

import { record, rollback, Undo } from './draft.js'
import { applyPatch } from './patch.js'
import { readonly } from './readonly.js'

// File format: a log, one JSON object per line.
//
//   {"v":1,"ts":"…","ops":[{"op":"replace","path":"","value":{…}}]}   snapshot
//   {"v":2,"ts":"…","ops":[{"op":"add","path":"/tasks/t1","value":{…}}]}
//
// - A line is one transaction: its ops are applied all or nothing.
// - "v" increases by exactly 1 per line, so a missing, duplicated or foreign
//   line is detected at open.
// - The state is the fold of the lines. Nothing is ever rewritten in place:
//   an update appends one line, so a crash can only damage the last line, and
//   open() drops a damaged last line.
// - Compaction is the only whole-file write: a new single-line file is
//   written next to the log, fsynced, then renamed over it. If the rename
//   fails, the log is kept as is. It happens when the log outgrows the state,
//   and at close.

/** Standard Schema (https://standardschema.dev): zod, valibot, arktype… */
export interface Schema<T = unknown> {
  readonly '~standard': {
    readonly validate: (
      value: unknown,
    ) => SchemaResult<T> | Promise<SchemaResult<T>>
  }
}

type SchemaResult<T> =
  | { readonly value: T; readonly issues?: undefined }
  | {
      readonly issues: ReadonlyArray<{
        readonly message: string
        readonly path?: ReadonlyArray<
          PropertyKey | { readonly key: PropertyKey }
        >
      }>
    }

export interface Options<T> {
  /** Validates the whole state at open and before every update is written */
  schema?: Schema<T>
  /**
   * When written lines are forced to the disk (default: false). Whatever the
   * value, an update survives a crash of the process, and a power cut can only
   * lose the most recent updates: earlier data is never damaged.
   * false: never. A power cut loses what the OS had not written yet, which
   * can be many seconds of updates.
   * 'everysec': once a second, in the background, if something was written.
   * A power cut loses at most about the last second. An update costs the same
   * as with false.
   * true: after every update. A power cut loses nothing, but each update blocks
   * for milliseconds.
   */
  fsync?: boolean | 'everysec'
  /**
   * Rewrite the log as a single line holding the state, when it grows past
   * the size of that line and at close (default: true). With false, the file
   * is only rewritten by compact(), and keeps every update until then.
   */
  autoCompact?: boolean
}

export type DeepReadonly<T> = T extends (infer U)[]
  ? ReadonlyArray<DeepReadonly<U>>
  : T extends object
  ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
  : T

// Below this many bytes of updates, compacting is not worth an fsync + rename
const COMPACT_MIN_BYTES = 1024 * 1024

const EVERYSEC_MS = 1000

// As a file name: keep everything in memory and write no file
const MEMORY = ':memory:'

// The dbs that hold a file, by file name
const opened = new Map<string, { close: () => void }>()

// A process that ends without close() leaves its files as they would be after
// it. Not run when the process is killed: the file is then still a valid log.
process.on('exit', () => {
  for (const db of [...opened.values()]) {
    try {
      db.close()
    } catch {
      // Nothing to lose: every line is already written
    }
  }
})

function code(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException).code
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function writeAll(fd: number, buf: Buffer): void {
  let offset = 0
  while (offset < buf.length) {
    offset += writeSync(fd, buf, offset, buf.length - offset)
  }
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

// On Windows a rename fails with EPERM/EACCES/EBUSY while another program
// (antivirus, indexer, sync client) holds the file open. It is transient.
function rename(from: string, to: string): void {
  for (let delay = 10; ; delay *= 2) {
    try {
      renameSync(from, to)
      return
    } catch (e) {
      const transient =
        process.platform === 'win32' &&
        ['EPERM', 'EACCES', 'EBUSY'].includes(code(e) ?? '')
      if (!transient || delay > 160) throw e
      sleep(delay)
    }
  }
}

// Makes a rename durable. Not possible (and not needed) on Windows.
function fsyncDir(dir: string): void {
  try {
    const fd = openSync(dir, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch {
    // Best effort
  }
}

interface Line {
  v: number
  ops: unknown[]
}

function parseLine(text: string): Line {
  const line = JSON.parse(text) as Partial<Line> | null
  if (typeof line !== 'object' || line === null) {
    throw new Error('not a JSON object')
  }
  if (!Number.isInteger(line.v) || (line.v as number) < 1) {
    throw new Error('"v" must be a positive integer')
  }
  if (!Array.isArray(line.ops)) throw new Error('"ops" must be an array')
  return line as Line
}

export class Db<T = unknown> implements Disposable {
  #file: string
  #tmp: string
  #memory: boolean
  #schema: Schema<T> | undefined
  #fsync: boolean | 'everysec'
  #autoCompact: boolean

  #fd = -1
  #ino = 0
  // Bytes of the file, of its first line, and log size before retrying a
  // compaction that failed
  #size = 0
  #snapshotBytes = 0
  #compactAfter = 0

  #data: unknown = undefined
  #version = 0
  #closed = false
  // Inside the function given to update()
  #updating = false

  // 'everysec' only: lines were written since the last fsync was started
  #dirty = false
  #timer: NodeJS.Timeout | undefined

  /** Use `open(file, init, options)` */
  constructor(file: string, init: T, options: Options<T> = {}) {
    this.#memory = file === MEMORY
    this.#file = this.#memory ? file : path.resolve(file)
    this.#tmp = `${this.#file}.tmp`

    // The file is a log, not a JSON document: do not let it be named like one
    if (!this.#memory && path.extname(this.#file).toLowerCase() !== '.jsonl') {
      throw new TypeError(
        `lowdb: the file name must end with .jsonl, got ${JSON.stringify(
          path.basename(this.#file),
        )}. To start from an existing JSON file: open('db.jsonl', JSON.parse(readFileSync('db.json', 'utf8')))`,
      )
    }
    this.#schema = options.schema
    this.#fsync = options.fsync ?? false
    this.#autoCompact = options.autoCompact ?? true

    if (![false, true, 'everysec'].includes(this.#fsync)) {
      throw new TypeError(
        `lowdb: fsync must be false, true or 'everysec', got ${JSON.stringify(
          options.fsync,
        )}`,
      )
    }
    if (opened.has(this.#file)) {
      throw new Error(
        `lowdb: ${
          this.#file
        } is already open in this process. Call open() once and share the returned db; two instances writing the same file would diverge.`,
      )
    }

    try {
      if (!this.#load()) this.#create(init)
      if (!this.#memory) opened.set(this.#file, this)
    } catch (e) {
      if (this.#fd !== -1) closeSync(this.#fd)
      this.#fd = -1
      throw e
    }
    this.#maybeCompact()

    if (this.#fsync === 'everysec') {
      this.#timer = setInterval(() => this.#sync(), EVERYSEC_MS)
      // The process must be able to exit without close()
      this.#timer.unref()
    }
  }

  /**
   * Current state, read-only: read it like any object, change it with `update`
   * only. Changing it directly throws. It is live: a value read
   * from it before a change shows the state after it.
   */
  get data(): DeepReadonly<T> {
    const data = this.#data
    return (
      typeof data === 'object' && data !== null ? readonly(data) : data
    ) as DeepReadonly<T>
  }

  /** Number of the last line written. Increases by 1 with every change. */
  get version(): number {
    return this.#version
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
    this.#assertOpen()
    if (typeof fn !== 'function') {
      throw new TypeError(
        'lowdb: update(fn) expects a function, e.g. db.update((draft) => { draft.key = 1 })',
      )
    }

    const journal: Undo[] = []
    const recording = record(this.#data as T, journal)
    const ops = recording.ops
    this.#updating = true
    try {
      const result: unknown = fn(recording.draft)
      if (result instanceof Promise) {
        throw new TypeError(
          'lowdb: update(fn) expects a synchronous function: do the async work first, then call db.update',
        )
      }
      if (ops.length === 0) return
      this.#validate(
        this.#data,
        'update rejected, the result does not match the schema',
      )
      const v = this.#version + 1
      this.#append(`{"v":${v},"ts":"${now()}","ops":[${ops.join(',')}]}\n`)
    } catch (e) {
      // Not written: put memory back as it was
      rollback(journal)
      throw e
    } finally {
      recording.end()
      this.#updating = false
    }

    this.#version++
    this.#maybeCompact()
  }

  /**
   * Rewrites the file as a single snapshot line. Happens automatically, so
   * there is normally no need to call it. Drops the history of updates.
   */
  compact(): void {
    this.#assertOpen()
    this.#assertUnchanged()
    this.#replace()
  }

  /**
   * Releases the file. Every line is already written, so forgetting it loses
   * no data. If the file holds updates, it is first rewritten as a single
   * line holding the state (unless autoCompact is false), so a closed file
   * shows the data and nothing else. Called when the process exits, unless
   * it is killed.
   */
  close(): void {
    if (this.#closed) return
    this.#assertOpen()
    try {
      if (this.#autoCompact && this.#size > this.#snapshotBytes) {
        try {
          // Never over a file that something else changed
          this.#assertUnchanged()
          this.#replace()
        } catch {
          // The log is valid as it is: tidying it up is not worth an error
        }
      }
      // 'everysec', and the file was not rewritten: force the last lines
      if (this.#dirty && this.#fd !== -1) fsyncSync(this.#fd)
    } finally {
      this.#release()
    }
  }

  // close() without the final fsync, for when the file can no longer be used
  #release(): void {
    this.#closed = true
    this.#dirty = false
    clearInterval(this.#timer)
    if (this.#fd !== -1) closeSync(this.#fd)
    this.#fd = -1
    opened.delete(this.#file)
  }

  // 'everysec': forces what was written to disk without blocking
  #sync(): void {
    if (!this.#dirty || this.#fd === -1) return
    this.#dirty = false
    const fd = this.#fd
    fsync(fd, (err) => {
      // Failed: try again at the next tick. Unless the file was closed or
      // replaced meanwhile: a compaction fsyncs the new file itself.
      if (err && fd === this.#fd) this.#dirty = true
    })
  }

  [Symbol.dispose](): void {
    this.close()
  }

  #assertOpen(): void {
    if (this.#updating) {
      throw new Error(
        'lowdb: the db cannot be changed, compacted or closed inside db.update(…): change the draft instead',
      )
    }
    if (this.#closed) {
      throw new Error(
        `lowdb: ${
          this.#file
        } is closed. If it was opened with \`using db = open(…)\`, it was closed at the end of that block (or of the module); use \`const db = open(…)\` for a db that lives as long as the process.`,
      )
    }
  }

  // Detects another writer (second process, manual edit, file replaced)
  // before it can make this instance and the file diverge
  #assertUnchanged(): void {
    if (this.#memory) return
    let stat
    try {
      stat = statSync(this.#file)
    } catch (e) {
      throw new Error(
        `lowdb: cannot access ${this.#file} (${code(
          e,
        )}). Was it moved or deleted while open?`,
      )
    }
    // The log only grows by this instance's appends, so its size is enough
    if (stat.ino !== this.#ino || stat.size !== this.#size) {
      throw new Error(
        `lowdb: ${
          this.#file
        } was changed by something else while open. Only one process may have it open. Close this db and open it again to reload.`,
      )
    }
  }

  #validate(data: unknown, context: string): void {
    if (this.#schema === undefined) return
    const result = this.#schema['~standard'].validate(data)
    if (result instanceof Promise) {
      throw new TypeError('lowdb: schema must validate synchronously')
    }
    if (result.issues === undefined) return
    const issues = result.issues.map((issue) => {
      const keys = (issue.path ?? []).map((s) =>
        String(typeof s === 'object' ? s.key : s),
      )
      return `${keys.length ? `/${keys.join('/')}: ` : ''}${issue.message}`
    })
    throw new Error(`lowdb: ${context}: ${issues.join('; ')}`)
  }

  #openFd(): void {
    this.#fd = openSync(this.#file, 'a')
    const stat = fstatSync(this.#fd)
    this.#ino = stat.ino
    this.#size = stat.size
  }

  #append(text: string): void {
    if (this.#memory) return
    this.#assertUnchanged()
    const buf = Buffer.from(text)
    try {
      writeAll(this.#fd, buf)
      if (this.#fsync === true) fsyncSync(this.#fd)
    } catch (e) {
      // Remove whatever part of the line was written. If that fails too, the
      // file and this instance can no longer be trusted to agree.
      try {
        truncateSync(this.#file, this.#size)
      } catch {
        this.#release()
      }
      throw e
    }
    this.#size += buf.length
    if (this.#fsync === 'everysec') this.#dirty = true
  }

  // Reads and replays the file. Returns false if there is nothing to load.
  #load(): boolean {
    if (this.#memory) return false
    let buf: Buffer
    try {
      buf = readFileSync(this.#file)
    } catch (e) {
      if (code(e) === 'ENOENT') return false
      throw e
    }

    const corrupt = (n: number, reason: string): Error =>
      new Error(
        `lowdb: ${
          this.#file
        } is corrupt at line ${n}: ${reason}. Nothing was changed; fix or remove that line by hand.`,
      )

    let doc: unknown = undefined
    let version = 0
    let lines = 0
    let pos = 0
    // Offset after the last good line, and whether that line lacks its "\n"
    let good = 0
    let unterminated = false

    for (let n = 1; pos < buf.length; n++) {
      const nl = buf.indexOf(10, pos)
      const end = nl === -1 ? buf.length : nl
      const next = nl === -1 ? buf.length : nl + 1
      const text = buf.toString('utf8', pos, end)
      pos = next

      if (text.trim() === '') {
        if (nl !== -1) good = next
        continue
      }

      let line: Line
      try {
        line = parseLine(text)
      } catch (e) {
        // An invalid last line with no "\n" is a write cut short by a crash:
        // it was never acknowledged, drop it
        if (nl === -1 && lines > 0) break
        throw corrupt(n, message(e))
      }
      if (lines > 0 && line.v !== version + 1) {
        throw corrupt(
          n,
          `expected "v":${version + 1}, found "v":${
            line.v
          } (two processes writing the same file, or a manual edit?)`,
        )
      }
      try {
        doc = applyPatch(doc, line.ops)
      } catch (e) {
        throw corrupt(n, message(e))
      }

      version = line.v
      lines++
      if (lines === 1) this.#snapshotBytes = next
      good = next
      unterminated = nl === -1
    }

    if (lines === 0) return false

    this.#validate(doc, `${this.#file} does not match the schema`)
    this.#data = doc
    this.#version = version

    if (good < buf.length) truncateSync(this.#file, good)
    this.#openFd()
    if (unterminated) {
      this.#append('\n')
      if (lines === 1) this.#snapshotBytes = this.#size
    }
    return true
  }

  #create(init: T): void {
    let data: unknown
    try {
      data = JSON.parse(JSON.stringify(init))
    } catch (e) {
      throw new TypeError(`lowdb: init is not JSON-serializable: ${message(e)}`)
    }
    this.#validate(data, 'init does not match the schema')
    this.#data = data
    this.#version = 1
    this.#replace()
  }

  #maybeCompact(): void {
    if (!this.#autoCompact) return
    const logBytes = this.#size - this.#snapshotBytes
    const threshold = Math.max(
      this.#snapshotBytes,
      COMPACT_MIN_BYTES,
      this.#compactAfter,
    )
    if (logBytes <= threshold) return
    try {
      this.#replace()
    } catch {
      // The update is already safely in the log: a failed compaction is not an
      // error, try again once the log has doubled
      this.#compactAfter = logBytes * 2
    }
  }

  // Atomically replaces the file with a single line holding the current state
  #replace(): void {
    if (this.#memory) return
    const buf = Buffer.from(
      `${JSON.stringify({
        v: this.#version,
        ts: now(),
        ops: [{ op: 'replace', path: '', value: this.#data }],
      })}\n`,
    )

    // 1. Write the new file completely, and to disk, next to the current one
    try {
      const fd = openSync(this.#tmp, 'w')
      try {
        writeAll(fd, buf)
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
    } catch (e) {
      rmSync(this.#tmp, { force: true })
      throw e
    }

    // 2. Swap. The current file is intact until the rename succeeds.
    const wasOpen = this.#fd !== -1
    if (wasOpen) closeSync(this.#fd)
    this.#fd = -1
    try {
      rename(this.#tmp, this.#file)
    } catch (e) {
      try {
        rmSync(this.#tmp, { force: true })
        if (wasOpen) this.#openFd()
      } catch {
        this.#release()
      }
      throw e
    }

    try {
      this.#openFd()
    } catch (e) {
      this.#release()
      throw e
    }
    fsyncDir(path.dirname(this.#file))
    // The new file holds the whole state and was fsynced before the swap
    this.#dirty = false
    this.#snapshotBytes = buf.length
    this.#compactAfter = 0
  }
}

function now(): string {
  return new Date().toISOString()
}

// Code written from memory of lowdb <= 7 must fail with the fix in the message
for (const name of ['read', 'write']) {
  Object.defineProperty(Db.prototype, name, {
    value() {
      throw new Error(
        `lowdb: db.${name}() no longer exists. The file is loaded by open(), and every change is written by db.update((draft) => { draft.key = value }).`,
      )
    },
  })
}

/**
 * Opens a JSONL database, creating it with `init` if the file does not exist.
 * Synchronous. One process, and one open() per file. The file name must end
 * with `.jsonl`. Pass ':memory:' instead of a file name to write no file, in
 * tests for instance: everything else behaves the same.
 *
 * @example
 * const db = open('db.jsonl', { tasks: {} })
 * db.update((draft) => {
 *   draft.tasks.t1 = { title: 'Write docs' }
 * })
 * db.data.tasks.t1.title // 'Write docs'
 */
export function open<T>(file: string, init: T, options?: Options<T>): Db<T> {
  return new Db(file, init, options)
}
