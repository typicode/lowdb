<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img alt="lowdb" src="assets/logo-light.svg" width="241">
  </picture>
</h1>

[![](http://img.shields.io/npm/dm/lowdb.svg?style=flat)](https://www.npmjs.org/package/lowdb) [![Node.js CI](https://github.com/typicode/lowdb/actions/workflows/node.js.yml/badge.svg)](https://github.com/typicode/lowdb/actions/workflows/node.js.yml)

> Small, fast and typed JSON database for Node 🦉

> [!NOTE]
> **New version**: built on [JSONL](https://jsonlines.org), [JSON Patch](https://datatracker.ietf.org/doc/html/rfc6902) and [Proxies](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Proxy). Rethought for code written by agents 🤖: one way to write, and mistakes throw with the fix.

```js
import { open } from "lowdb";

// Reads db.jsonl, or creates it with init if it does not exist
const init = { posts: [] };
const db = open("db.jsonl", init);

// Reads the data
db.data.posts; // []

// Changes the data: appends one line to db.jsonl
db.update((draft) => {
  draft.posts.push({ title: "lowdb is awesome", views: 100 });
});

// Reads with plain JavaScript: no query API
db.data.posts.filter((post) => post.views > 50); // [{ title: 'lowdb is awesome', views: 100 }]

// Changes outside db.update() throw, with the fix
db.data.posts[0].views = 0; // TypeError: lowdb: db.data is read-only. To change it: db.update(…)
```

`db.jsonl` after the update

```jsonl
{"posts":[]}
[{"op":"add","path":"/posts/0","value":{"title":"lowdb is awesome","views":100}}]
```

When the process exits, it is compacted back to the data

```jsonl
{"posts":[{"title":"lowdb is awesome","views":100}]}
```

## Sponsors

<br>
<br>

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

Node 22 or later.

## Why lowdb

An agent can write a JSON database, but it will ask you to choose: the file format, what a crash mid-write leaves, what a failed update does to the file. Then you maintain that code.

lowdb has made these choices, and it has no dependencies.

## Why JSONL

A JSON file has to be rewritten whole on every change. A JSONL file can grow one line at a time: lowdb writes the data on the first line, then appends one [JSON Patch](https://datatracker.ietf.org/doc/html/rfc6902) per update.

- an update takes microseconds, whatever the data size
- a crash cannot damage what is written
- a power cut can lose the last updates, nothing before
- the file stays readable with `cat`, `tail` or `jq`

It is compacted back to the data alone when it gets too large, on `db.close()` and when the process exits normally. After Ctrl+C or a kill, the file is not compacted, but nothing is lost.

## API

### Open

Reads the file into `db.data`, or creates it with the second argument if it does not exist. The data is always an object.

`:memory:` writes no file, for tests:

```js
const db = open(":memory:", { posts: [] });
```

### Read

`db.data` is the data, read-only. It is plain JavaScript: no query API, read it with the methods you already know.

```js
db.data.posts.find((post) => post.id === 1);
db.data.posts.filter((post) => post.views > 50);
db.data.posts.some((post) => post.tags.includes("lowdb"));
db.data.posts.reduce((total, post) => total + post.views, 0);
db.data.posts.toSorted((a, b) => b.views - a.views).slice(0, 10);
```

Methods that change the array in place, like `sort` or `push`, throw: use `toSorted`, or change it with `update`.

### Update

`update` gives you a draft of the data. Change it like any object.

```js
db.update((draft) => {
  draft.posts[0].views++;
  draft.posts.pop();
});
```

If the function throws, nothing changes.

With TypeScript, the draft is typed

```ts
type Data = { posts: { title: string; views: number }[] };

const db = open<Data>("db.jsonl", { posts: [] });

db.update((draft) => {
  draft.posts[0].veiws++; // Property 'veiws' does not exist
});
```

Validate what comes from outside before it goes in, with any validation library

```ts
import * as z from "zod";

const Post = z.object({ title: z.string(), views: z.number() });

db.update((draft) => {
  draft.posts.push(Post.parse(req.body));
});
```

### Close

Every update is already in the file: closing only compacts it and releases the file. A file can only be open once.

```js
// Lives as long as the process: closed when the process exits normally
const db = open("db.jsonl", { posts: [] });

// Closed by hand, to release the file earlier
db.close();
```

```js
// Closed at the end of the block: for a script or a test.
// `using` needs Node 24: on Node 22, call db.close()
{
  using db = open("db.jsonl", { posts: [] });
}
```

### Module reloads (HMR)

A dev server that reloads modules (HMR in Next.js, Vite…) runs `open` again while the first db still holds the file, which throws. Keep the db on `globalThis`, so a reload reuses it:

```ts
import { open, type Db } from "lowdb";

const g = globalThis as { db?: Db<Data> };

export const db = (g.db ??= open<Data>("db.jsonl", { posts: [] }));
```

## From v7 to v8

> [!IMPORTANT]
> v8 has breaking changes that make it better for agents.

```js
// v7
const db = await JSONFilePreset("db.json", { posts: [] });
await db.update(({ posts }) => posts.push(post));

// v8
const db = open("db.jsonl", { posts: [] });
db.update(({ posts }) => posts.push(post));
```

From an existing `db.json`:

```js
import { readFileSync } from "node:fs";

const db = open("db.jsonl", JSON.parse(readFileSync("db.json", "utf8")));
```

What v8 does better:

- **Faster writes**: v7 rewrote the whole file on each write, v8 appends one line. With 10,000 entries: about 1.7 ms → 7 µs.
- **No lost changes**: in v7, changing `db.data` without `db.write()` was silently lost. v8 throws.
- **No half-applied changes**: in v7, a failed `update` left `db.data` half changed. In v8, nothing changes.
- **One API**: `open`, instead of sync and async classes, presets and adapters.

## Limits

- One process per file. A second one is detected at its next write, not prevented.
- All the data is in memory.

If you need queries, large data or several processes, use SQLite.
