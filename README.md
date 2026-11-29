# lowdb [![](http://img.shields.io/npm/dm/lowdb.svg?style=flat)](https://www.npmjs.org/package/lowdb) [![Node.js CI](https://github.com/typicode/lowdb/actions/workflows/node.js.yml/badge.svg)](https://github.com/typicode/lowdb/actions/workflows/node.js.yml)

> Small JSON database for Node 🦉
>
> The design decisions, already made.
>
> Built on standards: JSONL, Standard Schema, JSON Patch, Proxies.

Open or create `db.jsonl`

```js
import { open } from "lowdb";

const db = open("db.jsonl", { posts: {} });
```

Change it

```js
db.update((draft) => {
  draft.posts[1] = { title: "lowdb is awesome", views: 100 };
});
```

```js
// db.jsonl, one line per update
{"v":1,"ts":"…","ops":[{"op":"replace","path":"","value":{"posts":{}}}]}
{"v":2,"ts":"…","ops":[{"op":"add","path":"/posts/1","value":{"title":"lowdb is awesome","views":100}}]}
```

Read it with plain JavaScript

```js
const { posts } = db.data;

posts[1].title; // 'lowdb is awesome'
Object.values(posts).filter((post) => post.views > 50);
```

It is read-only

```js
posts[1].views = 0; // TypeError: lowdb: db.data is read-only
```

No `await`, no `write()`. When `update` returns, the change is in the file.

## Sponsors

<br>
<br>

<p align="center">
  <a href="https://mockend.com/" target="_blank">
    <img src="https://jsonplaceholder.typicode.com/mockend.svg" height="70px">
  </a>
</p>

<p align="center">
  <a href="https://serpapi.com/?utm_source=typicode" target="_blank">
    <img src="https://github.com/user-attachments/assets/52b3039d-1e4c-4c68-951c-93f0f1e73611" height="70px">
  </a>
</p>

<br>
<br>

[Become a sponsor and have your company logo here](https://github.com/sponsors/typicode) 👉 [GitHub Sponsors](https://github.com/sponsors/typicode)

## Install

```sh
npm install lowdb
```

## For agents

An agent can write a JSON database in minutes. What takes time is choosing: the file format, what a crash can damage, how a write is made, what happens when it fails. lowdb is those choices, made, tested and measured.

- **One way to write**: `db.update((draft) => { ... })`. There is no `write()` to forget.
- **Plain JavaScript**: change the draft like any object, read `db.data` like any object. Nothing to learn.
- **Typed**: the draft has the type of the data, so a typo is a compile error.
- **Read-only data**: changing `db.data` outside `update` throws, it is never lost silently.
- **All or nothing**: if an update throws or fails the schema, the file and `db.data` are unchanged.
- **Errors say what to do**: code written for lowdb 7 (`db.read()`, `db.write()`, `db.data.x = 1`) throws with the fix in the message.
- **Synchronous**: no `await`, no race between two writes.
- **Fast**: an update takes microseconds, whatever the size of the data.
- **Easy to test**: `open(':memory:', init)` writes no file.

## Update

`update` gives a draft of the data. Change it like any object.

```js
db.update((draft) => {
  draft.posts[1].views++;
  draft.tags = ["news"];
  draft.tags.push("db");
  delete draft.posts[1];
});
```

It is all or nothing. If the function throws, nothing is written and `db.data` is unchanged.

With TypeScript, the draft has the type of the data

```ts
type Data = { posts: Record<string, { title: string; views: number }> };

const db = open<Data>("db.jsonl", { posts: {} });

db.update((draft) => {
  draft.posts[1].veiws++; // Property 'veiws' does not exist
});
```

## The file

The file is a log. An update appends one line of [JSON Patch](https://datatracker.ietf.org/doc/html/rfc6902) operations and nothing is rewritten, so:

- an update takes microseconds, whatever the size of the data
- a crash cannot damage what is already written

The log is rewritten as a single line when it grows too large, and when the db is closed or the process exits.

```js
db.close();
```

```js
// db.jsonl
{"v":2,"ts":"…","ops":[{"op":"replace","path":"","value":{"posts":{"1":{"title":"lowdb is awesome","views":100}}}}]}
```

To start from an existing JSON file

```js
import { readFileSync } from "node:fs";

const db = open("db.jsonl", JSON.parse(readFileSync("db.json", "utf8")));
```

## Schema

Pass a schema from Zod, Valibot, ArkType or any [Standard Schema](https://standardschema.dev) library. It is checked before every write, and gives `db.data` its type.

```js
import { z } from "zod";

const schema = z
  .object({
    posts: z.record(z.string(), z.object({ title: z.string(), views: z.number().min(0) })),
  })
  .strict();

const db = open("db.jsonl", { posts: {} }, { schema });

db.update((draft) => {
  draft.posts[1].views = -1;
});
// Error: lowdb: update rejected, the result does not match the schema: /posts/1/views: Too small: expected number to be >=0
```

## Options

```js
const db = open(
  "db.jsonl",
  { posts: {} },
  {
    schema,

    // When written lines are forced to the disk
    // false (default), 'everysec' or true
    fsync: "everysec",

    // Set to false to never rewrite the log as a single line
    autoCompact: true,
  },
);
```

## Tests

Use `:memory:` to write no file

```js
test("adds a post", () => {
  const db = open(":memory:", { posts: {} });
  db.update((draft) => {
    draft.posts[1] = { title: "hello", views: 0 };
  });
});
```

A file can be open only once. Close it, or let `using` do it.

```js
using db = open("test.jsonl", { posts: {} });
```

## From v7 to v8

```js
// v7
const db = await JSONFilePreset("db.json", { posts: [] });
await db.update(({ posts }) => posts.push(post));

// v8
const db = open("db.jsonl", { posts: [] });
db.update(({ posts }) => posts.push(post));
```

What v8 does better:

- **Faster writes at any size**: v7 rewrote the whole file at every write, v8 appends one line. With 10 000 entries, a write goes from about 1.7 ms to 7 µs.
- **No lost change**: in v7, a change to `db.data` without `db.write()` was lost silently. In v8 it throws.
- **No half-applied change**: in v7, an `update` that threw left `db.data` half changed. In v8 nothing changes.
- **Standard Schema support added**: the data is checked before every write.
- **One API**: `open`, instead of sync and async classes, presets and adapters.

## Limits

- One process per file.
- All the data is in memory.

If you need queries, large data or several processes, use SQLite.
