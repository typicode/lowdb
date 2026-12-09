import { deepEqual, equal, ok, throws } from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { open } from "./db.ts";
import { copy, lines, patches, replay, tmp } from "./helper.test.ts";

type Post = { title: string; views: number; tags: string[]; draft?: boolean };
type Data = { posts: Record<string, Post>; list: Post[]; log: string[] };

const post = (title: string, views = 0): Post => ({ title, views, tags: [] });
const init = (): Data => ({ posts: { a: post("a", 1) }, list: [], log: [] });

await test("update changes data with plain JavaScript, as one line of the file", () => {
  const file = tmp();
  const db = open(file, init());
  db.update((draft) => {
    const a = draft.posts["a"] as Post;
    a.views++;
    a.draft = true;
    delete a.draft;
    draft.posts["b"] = post("b");
    draft.log.push("added b");
  });

  deepEqual(db.data, {
    posts: { a: post("a", 2), b: post("b") },
    list: [],
    log: ["added b"],
  });
  deepEqual(lines(file)[1], [
    { op: "replace", path: "/posts/a/views", value: 2 },
    { op: "add", path: "/posts/a/draft", value: true },
    { op: "remove", path: "/posts/a/draft" },
    { op: "add", path: "/posts/b", value: post("b") },
    { op: "add", path: "/log/0", value: "added b" },
  ]);
  deepEqual(replay(file), copy(db.data));

  // Destructuring, as with lowdb <= 7
  db.update(({ log }) => log.push("again"));
  deepEqual(db.data.log, ["added b", "again"]);
  db.close();
});

await test("update records array methods", () => {
  const file = tmp();
  const db = open(file, init());
  const last = (): unknown[] | undefined => patches(file).at(-1);

  db.update(({ log }) => {
    equal(log.push("a", "b", "c"), 3);
    equal(log.unshift("z"), 4);
  });
  deepEqual(last(), [
    { op: "add", path: "/log/0", value: "a" },
    { op: "add", path: "/log/1", value: "b" },
    { op: "add", path: "/log/2", value: "c" },
    { op: "add", path: "/log/0", value: "z" },
  ]);
  deepEqual(db.data.log, ["z", "a", "b", "c"]);

  db.update(({ log }) => {
    equal(log.pop(), "c");
    equal(log.shift(), "z");
    deepEqual(log.splice(1, 1, "x", "y"), ["b"]);
    log[0] = "A";
    log[3] = "end";
  });
  deepEqual(last(), [
    { op: "remove", path: "/log/3" },
    { op: "remove", path: "/log/0" },
    { op: "remove", path: "/log/1" },
    { op: "add", path: "/log/1", value: "x" },
    { op: "add", path: "/log/2", value: "y" },
    { op: "replace", path: "/log/0", value: "A" },
    { op: "add", path: "/log/3", value: "end" },
  ]);
  deepEqual(db.data.log, ["A", "x", "y", "end"]);

  // The whole array is written again
  db.update(({ log }) => {
    equal(
      log.sort((a, b) => b.localeCompare(a)),
      log,
    );
    log.reverse();
    log.length = 2;
  });
  deepEqual(last(), [
    { op: "replace", path: "/log", value: ["y", "x", "end", "A"] },
    { op: "replace", path: "/log", value: ["A", "end", "x", "y"] },
    { op: "remove", path: "/log/3" },
    { op: "remove", path: "/log/2" },
  ]);
  deepEqual(db.data.log, ["A", "end"]);

  // Empty arrays, and methods that only read
  db.update(({ list, log }) => {
    equal(list.pop(), undefined);
    equal(list.shift(), undefined);
    deepEqual(
      log.map((l) => l.toLowerCase()),
      ["a", "end"],
    );
    deepEqual(log.slice().reverse(), ["end", "A"]);
  });
  equal(lines(file).length, 4, "nothing changed, nothing written");

  // One replace per item
  db.update(({ log }) => {
    log.push("x");
    log.copyWithin(0, 2);
    log.fill("f", 1);
  });
  deepEqual(db.data.log, ["x", "f", "f"]);
  deepEqual(last()?.slice(1), [
    { op: "replace", path: "/log/0", value: "x" },
    { op: "replace", path: "/log/1", value: "f" },
    { op: "replace", path: "/log/2", value: "f" },
  ]);
  deepEqual(replay(file), copy(db.data));
  db.close();
});

await test("update follows an array item that moved", () => {
  const file = tmp();
  const db = open(file, init());
  db.update(({ list }) => void list.push(post("one"), post("two"), post("three")));
  db.update(({ list }) => {
    const two = list[1] as Post;
    const three = list[2] as Post;
    list.shift();
    two.views = 2;
    list.reverse();
    three.tags.push("first");
  });
  deepEqual(patches(file).at(-1)?.slice(1), [
    { op: "replace", path: "/list/0/views", value: 2 },
    { op: "replace", path: "/list", value: [post("three"), post("two", 2)] },
    { op: "add", path: "/list/0/tags/0", value: "first" },
  ]);
  deepEqual(replay(file), copy(db.data));
  db.close();
});

await test("sort and reverse that change nothing write no line", () => {
  const file = tmp();
  const db = open(file, init());
  db.update(({ log }) => {
    log.push("a");
  });
  equal(lines(file).length, 2);

  // One element, already sorted: neither changes anything
  db.update(({ log, list }) => {
    log.sort();
    log.reverse();
    list.sort();
    list.reverse();
  });
  equal(lines(file).length, 2, "nothing changed, nothing written");

  db.update(({ log }) => {
    log.push("b");
  });
  equal(lines(file).length, 3);
  db.update(({ log }) => {
    log.sort();
  });
  equal(lines(file).length, 3, "an already sorted array is unchanged");

  // A sort that does change something still writes its line
  db.update(({ log }) => {
    equal(
      log.sort((a, b) => b.localeCompare(a)),
      log,
    );
    log.reverse();
  });
  equal(lines(file).length, 4);
  deepEqual(db.data.log, ["a", "b"]);
  deepEqual(replay(file), copy(db.data));
  db.close();
});

await test("a failed update changes neither the file nor data", () => {
  const file = tmp();
  const db = open(file, init());
  db.update(({ list, log }) => {
    list.push(post("one", 1), post("two", 2));
    log.push("x");
  });
  const before = readFileSync(file);
  const data = db.data;
  const content = copy(db.data);
  const mess = (draft: Data): void => {
    draft.posts["b"] = post("b");
    delete draft.posts["a"];
    draft.list.sort((a, b) => b.views - a.views);
    draft.list.splice(0, 1, post("three"), post("four"));
    (draft.list[1] as Post).tags.push("t");
    draft.list.length = 1;
    draft.log.pop();
  };
  const unchanged = (): void => {
    deepEqual(readFileSync(file), before);
    equal(db.data, data);
    deepEqual(db.data, content);
  };

  throws(
    () =>
      db.update((draft) => {
        mess(draft);
        throw new Error("boom");
      }),
    /boom/,
  );
  unchanged();

  // A value that was removed can no longer be changed
  throws(
    () =>
      db.update((draft) => {
        const a = draft.posts["a"] as Post;
        delete draft.posts["a"];
        a.views = 9;
      }),
    /removed or replaced earlier in this update/,
  );
  unchanged();

  // Values that are not JSON, and holes
  const bad: ((draft: Data) => unknown)[] = [
    (draft) => (draft.posts["b"] = undefined as never),
    (draft) => (draft.posts["b"] = 1n as never),
    (draft) => (draft.log[5] = "hole"),
    // oxlint-disable-next-line typescript/no-array-delete -- what is tested
    (draft) => delete draft.log[0],
    (draft) => (draft.log.length = 5),
    // The function given to sort gets read-only values
    (draft) =>
      draft.list.sort((a) => {
        a.views = 0;
        return 0;
      }),
    (draft) => Object.defineProperty(draft, "x", { value: 1 }),
    (draft) => Object.freeze(draft.posts),
  ];
  for (const fn of bad) {
    throws(
      () =>
        db.update((draft) => {
          draft.log.push("applied first");
          fn(draft);
        }),
      TypeError,
      String(fn),
    );
    unchanged();
  }

  // Not synchronous
  throws(
    () =>
      db.update((async (draft: Data) => {
        draft.log.push("before await");
        await Promise.resolve();
        // Throws on the dead draft: must not crash the process later
        draft.log.push("after await");
      }) as never),
    /synchronous/,
  );
  unchanged();

  // The db itself cannot be used inside
  for (const fn of [() => db.update(() => undefined), () => db.close()]) {
    throws(() => db.update(fn), /inside db\.update/);
    unchanged();
  }

  // A draft is dead once update has returned
  let kept: Data | undefined;
  db.update((draft) => {
    kept = draft;
  });
  throws(() => kept?.log.push("late"), /after its db\.update/);
  throws(() => delete kept?.posts["a"], /after its db\.update/);
  unchanged();

  db.update(({ log }) => void log.push("still works"));
  equal(db.data.log.at(-1), "still works");
  db.close();
});

await test("update puts copies in the state", () => {
  const file = tmp();
  const db = open<Record<string, unknown>>(file, {});
  const mine = { at: new Date(0), gone: undefined, n: 1 };
  db.update((draft) => {
    draft["x"] = mine;
    // A value of the draft: copied too, never shared
    draft["y"] = draft["x"];
    (draft["x"] as typeof mine).n = 2;
    draft["a/b~c"] = { "d/e": 1 };
    (draft["a/b~c"] as Record<string, number>)["d/e"] = 2;
  });
  mine.n = 99;
  deepEqual(db.data, {
    x: { at: "1970-01-01T00:00:00.000Z", n: 2 },
    y: { at: "1970-01-01T00:00:00.000Z", n: 1 },
    "a/b~c": { "d/e": 2 },
  });
  deepEqual(replay(file), copy(db.data));

  // Removed values are handed out as copies: changing one changes nothing
  db.update((draft) => {
    draft["list"] = [{ n: 1 }];
  });
  throws(
    () =>
      db.update((draft) => {
        const [removed] = (draft["list"] as { n: number }[]).splice(0, 1);
        ok(removed);
        removed.n = 2;
        throw new Error("boom");
      }),
    /boom/,
  );
  const after: Record<string, unknown> = db.data;
  deepEqual(after["list"], [{ n: 1 }]);
  deepEqual(replay(file), copy(db.data));
  db.close();
});

await test("update never writes a line that cannot be read back", () => {
  const file = tmp();
  // An own "__proto__" key, as JSON.parse makes it
  const db = open<Record<string, { x: number }>>(file, JSON.parse('{"__proto__":{"x":1}}'));
  throws(
    () => db.update((draft) => void ((draft["__proto__"] as { x: number }).x = 2)),
    /"__proto__" cannot be used/,
  );
  throws(() => db.update((draft) => void delete draft["__proto__"]), /"__proto__" cannot be used/);
  equal(lines(file).length, 1);
  db.close();
  deepEqual(replay(file), JSON.parse('{"__proto__":{"x":1}}'));
});

await test("update behaves like plain JavaScript, and the file replays to memory", () => {
  // Deterministic random numbers
  let seed = 42;
  const rnd = (n: number): number => {
    seed = (seed * 1664525 + 1013904223) % 2 ** 32;
    return seed % n;
  };
  const key = (): string => `k${rnd(6)}`;

  // A random change, applicable to a draft and to a plain object alike
  function change(): (d: Data) => void {
    const k = key();
    const n = rnd(100);
    const a = rnd(9) - 4;
    const b = rnd(5) - 1;
    const choices: ((d: Data) => void)[] = [
      (d) => (d.posts[k] = post(`p${n}`, n)),
      (d) => delete d.posts[k],
      (d) => {
        const p = d.posts[k];
        if (p) p.views += n;
      },
      (d) => d.posts[k]?.tags.push(`t${n}`),
      (d) => d.posts[k]?.tags.splice(a, b, `s${n}`),
      (d) => d.list.push(post(`l${n}`, n), post(`m${n}`)),
      (d) => d.list.unshift(post(`u${n}`, n)),
      (d) => d.list.pop(),
      (d) => d.list.shift(),
      (d) => d.list.splice(a, b),
      (d) => d.list.splice(a, b, post(`s${n}`, n)),
      (d) => d.list.splice(a),
      (d) => d.list.sort((x, y) => x.views - y.views || x.title.localeCompare(y.title)),
      (d) => d.list.reverse(),
      (d) => {
        const item = d.list[n % (d.list.length || 1)];
        d.list.shift();
        d.list.reverse();
        // Removed by the shift if it was the first one
        if (item && d.list.includes(item)) item.title = `moved ${n}`;
      },
      (d) => {
        if (d.list.length > 2) d.list.length -= 2;
      },
      (d) => {
        if (d.list.length > 0) d.list[n % d.list.length] = post(`r${n}`);
      },
      (d) => (d.list[d.list.length] = post(`e${n}`)),
      (d) => {
        if (d.posts[k]) d.list.push(d.posts[k] as Post);
      },
      (d) => d.log.push(`log ${n}`),
    ];
    return choices[rnd(choices.length)] as (d: Data) => void;
  }

  const file = tmp();
  const db = open(file, init());
  let model = init();
  for (let i = 0; i < 400; i++) {
    const changes = Array.from({ length: 1 + rnd(4) }, change);
    const failing = rnd(10) === 0;
    const next = structuredClone(model);
    for (const fn of changes) fn(next);

    if (failing) {
      throws(() =>
        db.update((draft) => {
          for (const fn of changes) fn(draft);
          throw new Error("boom");
        }),
      );
    } else {
      db.update((draft) => {
        for (const fn of changes) fn(draft);
      });
      model = next;
    }
    deepEqual(copy(db.data), model, `update ${i}`);
    if (i % 20 === 0) deepEqual(replay(file), model, `replay ${i}`);
  }
  deepEqual(replay(file), model);
  db.close();

  const again = open(file, init());
  deepEqual(copy(again.data), model);
  again.close();
});
