// Helpers shared by the tests. Not part of the published package.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** A file name in a new, empty directory */
export function tmp(): string {
  return path.join(mkdtempSync(path.join(tmpdir(), "lowdb-")), "db.jsonl");
}

/** A copy that can be changed (structuredClone refuses a proxy) */
export function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export type FileLine = { v: number; ts?: string; ops: unknown[] };

/** The lines of a file, parsed */
export function lines(file: string): FileLine[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as FileLine);
}
