// Helpers shared by the tests. Not part of the published package.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { applyPatch } from "./patch.ts";

/** A new, empty directory */
export function tmpDir(): string {
  return mkdtempSync(path.join(tmpdir(), "lowdb-"));
}

/** A file name in a new, empty directory */
export function tmp(): string {
  return path.join(tmpDir(), "db.jsonl");
}

/** A copy that can be changed (structuredClone refuses a proxy) */
export function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** The lines of a file, parsed: the data, then one array of operations each */
export function lines(file: string): unknown[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as unknown);
}

/** What opening the file again would give, before any compaction */
export function replay(file: string): unknown {
  const [data, ...updates] = lines(file);
  for (const ops of updates) applyPatch(data, ops as unknown[]);
  return data;
}

/** The update lines of a file: one array of operations each */
export function patches(file: string): unknown[][] {
  return lines(file).slice(1) as unknown[][];
}
