// The file, as text that only grows: it knows nothing of what the lines hold.
//
// - append() adds text at the end. Nothing is ever rewritten in place, so a
//   crash can only damage the end of the file.
// - replace() is the only whole-file write: the new content is written next to
//   the file, forced to disk, then renamed over it. If the rename fails, the
//   file is kept as it is.
// - One process, and one Log per file: anything else that changes the file is
//   detected before the next write.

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
  writeFileSync,
} from "node:fs";
import path from "node:path";

const EVERYSEC_MS = 1000;

// The files held by a Log
const held = new Set<string>();

function code(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException).code;
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// On Windows a rename fails with EPERM/EACCES/EBUSY while another program
// (antivirus, indexer, sync client) holds the file open. It is transient.
function rename(from: string, to: string): void {
  for (let delay = 10; ; delay *= 2) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      const transient =
        process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(code(e) ?? "");
      if (!transient || delay > 160) throw e;
      sleep(delay);
    }
  }
}

// Makes a rename durable. Not possible (and not needed) on Windows.
function fsyncDir(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Best effort
  }
}

export class Log {
  readonly file: string;
  #fsync: boolean | "everysec";

  #fd = -1;
  #ino = 0;
  #size = 0;
  #snapshotBytes = 0;
  #closed = false;

  // 'everysec' only: text was written since the last fsync was started
  #dirty = false;
  #timer: NodeJS.Timeout | undefined;

  /** `file` is an absolute path. Throws if a Log already holds it. */
  constructor(file: string, fsync: boolean | "everysec") {
    if (held.has(file)) {
      throw new Error(
        `lowdb: ${file} is already open in this process. Call open() once and share the returned db; two instances writing the same file would diverge.`,
      );
    }
    held.add(file);
    this.file = file;
    this.#fsync = fsync;

    if (fsync === "everysec") {
      this.#timer = setInterval(() => this.#sync(), EVERYSEC_MS);
      // The process must be able to exit without close()
      this.#timer.unref();
    }
  }

  /** Bytes of the file */
  get size(): number {
    return this.#size;
  }

  /** Bytes of the file after the last replace(): what was appended comes after */
  get snapshotBytes(): number {
    return this.#snapshotBytes;
  }

  /** The file was released: by close(), or because it can no longer be trusted */
  get closed(): boolean {
    return this.#closed;
  }

  /** The content of the file, or undefined if there is no file */
  read(): Buffer | undefined {
    try {
      const buf = readFileSync(this.file);
      this.#size = buf.length;
      return buf;
    } catch (e) {
      if (code(e) === "ENOENT") return undefined;
      throw e;
    }
  }

  /**
   * Starts appending to the file that read() returned: what comes after `end`
   * is dropped, the first `snapshotBytes` bytes are its first line, and a
   * missing last "\n" is added if `unterminated`.
   */
  resume(end: number, snapshotBytes: number, unterminated: boolean): void {
    if (end < this.#size) truncateSync(this.file, end);
    this.#openFd();
    this.#snapshotBytes = snapshotBytes;
    if (unterminated) {
      this.append("\n");
      // The first line was the unterminated one
      if (snapshotBytes === end) this.#snapshotBytes = this.#size;
    }
  }

  /** Adds text at the end of the file. When it returns, the text is written. */
  append(text: string): void {
    this.#assertUnchanged();
    const buf = Buffer.from(text);
    try {
      writeFileSync(this.#fd, buf, { flush: this.#fsync === true });
    } catch (e) {
      // Remove whatever part of the text was written. If that fails too, the
      // file can no longer be trusted to hold what was acknowledged.
      try {
        truncateSync(this.file, this.#size);
      } catch {
        this.#release();
      }
      throw e;
    }
    this.#size += buf.length;
    if (this.#fsync === "everysec") this.#dirty = true;
  }

  /** Atomically replaces the content of the file, or creates the file */
  replace(text: string): void {
    const wasOpen = this.#fd !== -1;
    // Never over a file that something else changed
    if (wasOpen) this.#assertUnchanged();
    const tmp = `${this.file}.tmp`;
    const buf = Buffer.from(text);

    // 1. Write the new file completely, and to disk, next to the current one
    try {
      writeFileSync(tmp, buf, { flush: true });
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }

    // 2. Swap. The current file is intact until the rename succeeds.
    this.#closeFd();
    try {
      rename(tmp, this.file);
    } catch (e) {
      try {
        rmSync(tmp, { force: true });
        if (wasOpen) this.#openFd();
      } catch {
        this.#release();
      }
      throw e;
    }

    try {
      this.#openFd();
    } catch (e) {
      this.#release();
      throw e;
    }
    fsyncDir(path.dirname(this.file));
    // The new file holds everything and was forced to disk before the swap
    this.#dirty = false;
    this.#snapshotBytes = buf.length;
  }

  /** Releases the file, after forcing to disk what 'everysec' has not yet */
  close(): void {
    if (this.#closed) return;
    try {
      if (this.#dirty && this.#fd !== -1) fsyncSync(this.#fd);
    } finally {
      this.#release();
    }
  }

  #release(): void {
    this.#closed = true;
    this.#dirty = false;
    clearInterval(this.#timer);
    this.#closeFd();
    held.delete(this.file);
  }

  // 'everysec': forces what was written to disk without blocking
  #sync(): void {
    if (!this.#dirty || this.#fd === -1) return;
    this.#dirty = false;
    const fd = this.#fd;
    fsync(fd, (err) => {
      // Failed: try again at the next tick. Unless the file was closed or
      // replaced meanwhile: replace() forces the new file to disk itself.
      if (err && fd === this.#fd) this.#dirty = true;
    });
  }

  // Detects another writer (second process, manual edit, file replaced)
  // before it can make this instance and the file diverge
  #assertUnchanged(): void {
    let stat;
    try {
      stat = statSync(this.file);
    } catch (e) {
      throw new Error(
        `lowdb: cannot access ${this.file} (${code(e)}). Was it moved or deleted while open?`,
        { cause: e },
      );
    }
    // The file only grows by this instance's appends, so its size is enough
    if (stat.ino !== this.#ino || stat.size !== this.#size) {
      throw new Error(
        `lowdb: ${this.file} was changed by something else while open. Only one process may have it open. Close this db and open it again to reload.`,
      );
    }
  }

  #closeFd(): void {
    if (this.#fd !== -1) closeSync(this.#fd);
    this.#fd = -1;
  }

  #openFd(): void {
    this.#fd = openSync(this.file, "a");
    const stat = fstatSync(this.#fd);
    this.#ino = stat.ino;
    this.#size = stat.size;
  }
}
