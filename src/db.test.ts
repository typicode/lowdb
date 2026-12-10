import { deepEqual, equal, ok, throws } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";

import { open } from "./db.ts";
import * as api from "./index.ts";
import { copy, lines, tmp, tmpDir } from "./helper.test.ts";

type Task = { title: string; status: "todo" | "done" };
type Data = { tasks: Record<string, Task>; log: string[] };

const init: Data = { tasks: {}, log: [] };

const addT1 = (draft: Data): void => {
  draft.tasks["t1"] = { title: "a", status: "todo" };
};
const push = (value: string) => (draft: Data) => void draft.log.push(value);

await test("creates, updates and reloads", () => {
  const file = tmp();
  const db = open(file, init);
  deepEqual(db.data, init);

  db.update(addT1);
  db.update(push("x"));
  deepEqual(lines(file), [
    init,
    [{ op: "add", path: "/tasks/t1", value: { title: "a", status: "todo" } }],
    [{ op: "add", path: "/log/0", value: "x" }],
  ]);
  const expected = copy(db.data);
  db.close();

  // init is ignored when the file exists
  const again = open(file, { tasks: {}, log: ["ignored"] });
  deepEqual(again.data, expected);
  again.close();
});

await test("data is read-only and live", () => {
  const file = tmp();
  const db = open(file, init);
  db.update((draft) => {
    addT1(draft);
    draft.log = ["x", "a"];
  });
  const data = db.data as Data;
  const t1 = data.tasks["t1"] as Task;
  const before = readFileSync(file);
  const content = copy(data);

  // Every way of changing it throws, at any depth
  const changes: (() => unknown)[] = [
    () => ((db as unknown as { data: Data }).data = init),
    () => data.log.push("y"),
    () => data.log.sort(),
    () => (data.log.length = 0),
    () => (t1.status = "done"),
    () => delete data.tasks["t1"],
    () => Object.defineProperty(t1, "status", { value: "done" }),
    () => void Object.setPrototypeOf(t1, null),
    () => Object.freeze(data.tasks),
    // Values reached another way are read-only too
    () => ((Object.values(data.tasks)[0] as Task).status = "done"),
    () => {
      const desc = Object.getOwnPropertyDescriptor(data.tasks, "t1");
      ((desc as PropertyDescriptor).value as Task).status = "done";
    },
  ];
  for (const change of changes) throws(change, TypeError, String(change));
  throws(() => (t1.status = "done"), /db\.data is read-only.*db\.update/);
  deepEqual(db.data, content);
  deepEqual(readFileSync(file), before);

  // Reading is plain JavaScript
  deepEqual(
    Object.values(data.tasks).filter((t) => t.status === "todo"),
    [{ title: "a", status: "todo" }],
  );
  deepEqual([...data.log, "y"], ["x", "a", "y"]);
  equal(JSON.stringify(data), JSON.stringify(content));

  // Live: what was read before an update shows the state after it
  db.update((draft) => void ((draft.tasks["t1"] as Task).status = "done"));
  equal(db.data.tasks["t1"], t1);
  equal(t1.status, "done");
  db.close();
});

await test(":memory: behaves the same and writes no file", () => {
  const cwd = readdirSync(".");
  const db = open(":memory:", init);
  // Several at once, each with its own data
  const other = open(":memory:", { list: ["a"] });

  db.update(addT1);
  other.update((draft) => void draft.list.push("b"));
  deepEqual(db.data, { tasks: { t1: { title: "a", status: "todo" } }, log: [] });
  deepEqual(other.data, { list: ["a", "b"] });
  deepEqual(init, { tasks: {}, log: [] });

  db.close();
  other.close();
  throws(() => db.update(addT1), /closed/);
  deepEqual(readdirSync("."), cwd);
});

await test("a write cut at any byte of the last line is dropped", () => {
  const file = tmp();
  const db = open(file, init);
  db.update(addT1);
  const committed = readFileSync(file);
  const expected = copy(db.data);
  db.update(push("é — last line"));
  const full = readFileSync(file);
  const expectedFull = copy(db.data);
  db.close();

  // Every possible crash point: from "nothing written" to "all but the \n"
  for (let size = committed.length; size < full.length; size++) {
    const file = tmp();
    writeFileSync(file, full.subarray(0, size));
    const recovered = open(file, init);

    // Complete JSON, only the newline is missing: the line counts
    const whole = size === full.length - 1;
    deepEqual(recovered.data, whole ? expectedFull : expected, `cut at byte ${size}`);
    deepEqual(readFileSync(file), whole ? full : committed);

    // And the file is appendable again
    recovered.update(push("after crash"));
    recovered.close();
    const reopened = open(file, init);
    equal(reopened.data.log.at(-1), "after crash");
    reopened.close();
  }
});

await test("a tail of zeros or garbage left by a power cut is dropped", () => {
  for (const garbage of [Buffer.alloc(4096), Buffer.from('[{"op\0\0')]) {
    const file = tmp();
    const db = open(file, init);
    db.update(addT1);
    const expected = copy(db.data);
    db.close();
    const committed = readFileSync(file);

    appendFileSync(file, garbage);
    const recovered = open(file, init);
    deepEqual(recovered.data, expected);
    deepEqual(readFileSync(file), committed);
    recovered.close();
  }
});

await test("damage that is not a cut last line is reported, not repaired", () => {
  const cases: [name: string, edit: (l: string[]) => string[], msg: RegExp][] = [
    ["invalid middle line", (l) => [l[0]!, '[{"op', l[2]!], /line 2/],
    ["not an array", (l) => [l[0]!, "{}", l[2]!], /line 2: not a JSON array/],
    ["invalid last line with a newline", (l) => [...l, "garbage"], /line 4/],
    [
      "patch that does not apply",
      (l) => [l[0]!, l[2]!.replace("/log", "/nope")],
      /line 2: ops\[0\]/,
    ],
  ];

  for (const [name, edit, msg] of cases) {
    const file = tmp();
    const db = open(file, init);
    db.update(addT1);
    db.update(push("x"));
    const text = readFileSync(file, "utf8");
    db.close();

    writeFileSync(file, `${edit(text.trimEnd().split("\n")).join("\n")}\n`);
    const before = readFileSync(file);
    throws(() => open(file, init), msg, name);
    throws(() => open(file, init), /is corrupt at line/, name);
    deepEqual(readFileSync(file), before, `${name}: file must be left as is`);
  }

  // A cut first line is not a crash: nothing was ever acknowledged
  const file = tmp();
  writeFileSync(file, '{"tasks":');
  throws(() => open(file, init), /line 1/);
});

await test("an empty or blank file is initialised", () => {
  for (const content of ["", "\n\n  \n"]) {
    const file = tmp();
    writeFileSync(file, content);
    const db = open(file, init);
    deepEqual(db.data, init);
    deepEqual(lines(file), [init]);
    db.close();
  }
});

await test("compacts by itself once the log outgrows the snapshot", () => {
  const file = tmp();
  const db = open<{ n: number; blob: string }>(file, { n: 0, blob: "" });
  const blob = "x".repeat(64 * 1024);
  let compactions = 0;
  let previous = 1;
  for (let i = 1; i <= 40; i++) {
    db.update((draft) => {
      draft.n = i;
      draft.blob = blob + i;
    });
    const count = lines(file).length;
    if (count < previous) compactions++;
    previous = count;
  }
  ok(compactions >= 1, "expected at least one automatic compaction");
  db.close();

  const again = open(file, { n: 0, blob: "" });
  equal(again.data.n, 40);
  again.close();
});

await test("close leaves a single line holding the state", () => {
  const file = tmp();
  // A temp file left by a compaction interrupted by a crash is harmless
  writeFileSync(`${file}.tmp`, "leftover");
  const db = open(file, init);
  db.update(addT1);
  db.update(push("x"));
  const expected = copy(db.data);
  db.close();
  deepEqual(lines(file), [expected]);
  deepEqual(readdirSync(path.dirname(file)), ["db.jsonl"]);

  // Nothing was changed: the file is not rewritten
  const { ino } = statSync(file);
  const again = open(file, init);
  deepEqual(again.data, expected);
  again.close();
  equal(statSync(file).ino, ino);

  // Compacted through a symlink: the file it points to is rewritten, the link stays
  const dir = tmpDir();
  const link = `${dir}/link.jsonl`;
  symlinkSync(file, link);
  const linked = open(link, init);
  linked.update(push("y"));
  linked.close();
  ok(lstatSync(link).isSymbolicLink());
  equal(lines(file).length, 1);
  equal((lines(link)[0] as Data).log.at(-1), "y");

  // Same for a line that only lacked its newline
  const text = readFileSync(file, "utf8");
  writeFileSync(file, text.trimEnd());
  const { ino: ino2 } = statSync(file);
  open(file, init).close();
  equal(statSync(file).ino, ino2);
  equal(readFileSync(file, "utf8"), text);

  // It cannot be rewritten: close does not throw and the log is intact
  const stuck = open(file, init);
  stuck.update(push("y"));
  const before = readFileSync(file);
  mkdirSync(`${file}.tmp`);
  stuck.close();
  deepEqual(readFileSync(file), before);
});

await test("a second writer is detected", () => {
  const file = tmp();
  const db = open(file, init);

  // Same process
  throws(() => open(file, init), /already open in this process/);
  throws(() => open(path.relative(process.cwd(), file), init), /already open/);
  // Through a symlink, or with another case where the disk ignores it
  const link = path.join(path.dirname(file), "link.jsonl");
  symlinkSync(file, link);
  throws(() => open(link, init), /already open/);
  const upper = path.join(path.dirname(file), "DB.jsonl");
  if (existsSync(upper)) throws(() => open(upper, init), /already open/);

  // Something else appends to the file
  db.update(addT1);
  appendFileSync(file, '[{"op":"add","path":"/log/0","value":"x"}]\n');
  const before = readFileSync(file);
  throws(() => db.update(push("not written")), /was changed by something else while open/);
  deepEqual(db.data.log, [], "memory is rolled back when the write is refused");
  deepEqual(readFileSync(file), before);
  db.close();

  // After close, the file can be opened again and has both writes
  const again = open(file, init);
  deepEqual(again.data.log, ["x"]);
  again.close();
});

await test("close and Symbol.dispose", () => {
  const db = open(tmp(), init);
  db.update(addT1);
  db[Symbol.dispose]();
  db.close();
  throws(() => db.update(addT1), /is closed.*using db = open/);
  // Still readable
  equal(db.data.tasks["t1"]?.title, "a");
});

await test("a write error that cannot be undone releases the file", (t) => {
  const file = tmp();
  const db = open(file, init);
  // The append fails, and so does removing what it may have written
  const fail = (): never => {
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  };
  t.mock.method(fs, "writeFileSync", fail);
  t.mock.method(fs, "truncateSync", fail);
  syncBuiltinESMExports();
  try {
    throws(() => db.update(addT1), /ENOSPC/);
  } finally {
    // log.ts imports them by name: put those bindings back too
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }

  throws(() => db.update(addT1), /released after a write error.*Open it again/);
  db.close();
  throws(() => db.update(addT1), /is closed/);
  // Nothing acknowledged was lost
  const again = open(file, init);
  deepEqual(again.data, init);
  again.close();
});

await test("the file must be named .jsonl", () => {
  const dir = tmpDir();
  for (const name of ["db", "db.json", "db.ndjson"]) {
    throws(
      () => open(path.join(dir, name), {}),
      /the file name must end with \.jsonl, got ".*"\. To start from an existing JSON file/,
      name,
    );
  }
  deepEqual(readdirSync(dir), []);
  open(path.join(dir, "DB.JSONL"), {}).close();
});

await test("the data is an object", () => {
  // Refused by the types
  // @ts-expect-error an array is not an object here
  void (() => open<string[]>(tmp(), []));

  // Without types: refused before a file open() could not read is written
  for (const init of [[], null, 1, undefined]) {
    const file = tmp();
    throws(() => open(file, init as never), /lowdb: init must be an object/);
    ok(!existsSync(file));
  }

  // A file whose data is not an object
  const file = tmp();
  writeFileSync(file, "[1,2]\n");
  throws(() => open(file, {}), /corrupt at line 1: the data must be an object/);
});

await test("a process that ends without close() leaves a closed file", () => {
  const run = (file: string, end: string): number | null => {
    const code = `
      import { open } from ${JSON.stringify(new URL("./db.ts", import.meta.url))}
      const db = open(process.argv[1], { n: 0 })
      db.update((draft) => { draft.n = 1 })
      db.update((draft) => { draft.n = 2 })
      ${end}
    `;
    return spawnSync(process.execPath, ["--input-type=module", "-e", code, file], {
      stdio: "ignore",
    }).status;
  };

  // Ends by itself, calls process.exit, or throws
  for (const [end, status] of [
    ["", 0],
    ["process.exit(3)", 3],
    ['throw new Error("uncaught")', 1],
  ] as const) {
    const file = tmp();
    equal(run(file, end), status, end);
    deepEqual(lines(file), [{ n: 2 }], end);
  }

  // Killed: nothing runs, the file is still a log, and nothing is lost
  const file = tmp();
  run(file, 'process.kill(process.pid, "SIGKILL")');
  equal(lines(file).length, 3);
  const db = open(file, { n: 0 });
  deepEqual(db.data, { n: 2 });
  db.close();
});

await test("the package exports open and nothing else", () => {
  deepEqual(Object.keys(api), ["open"]);
  equal(api.open, open);
});
