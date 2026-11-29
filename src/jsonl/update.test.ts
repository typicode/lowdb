import { deepEqual, equal, ok, throws } from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { temporaryDirectory } from 'tempy'

import { open, Schema } from './db.js'
import { applyPatch } from './patch.js'

type Post = { title: string; views: number; tags: string[]; draft?: boolean }
type Data = { posts: Record<string, Post>; list: Post[]; log: string[] }

const post = (title: string, views = 0): Post => ({ title, views, tags: [] })
const init = (): Data => ({ posts: { a: post('a', 1) }, list: [], log: [] })

function tmp(): string {
  return path.join(temporaryDirectory(), 'db.jsonl')
}

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function lines(file: string): { v: number; ops: unknown[] }[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as { v: number; ops: unknown[] })
}

// What opening the file again would give
function replay(file: string): unknown {
  return lines(file).reduce<unknown>(
    (doc, line) => applyPatch(doc, line.ops),
    undefined,
  )
}

await test('update changes data with plain JavaScript, as one line of the file', () => {
  const file = tmp()
  const db = open(file, init(), { autoCompact: false })
  db.update((draft) => {
    const a = draft.posts['a'] as Post
    a.views++
    a.draft = true
    delete a.draft
    draft.posts['b'] = post('b')
    draft.log.push('added b')
  })

  equal(db.version, 2)
  deepEqual(db.data, {
    posts: { a: post('a', 2), b: post('b') },
    list: [],
    log: ['added b'],
  })
  deepEqual(lines(file)[1]?.ops, [
    { op: 'replace', path: '/posts/a/views', value: 2 },
    { op: 'add', path: '/posts/a/draft', value: true },
    { op: 'remove', path: '/posts/a/draft' },
    { op: 'add', path: '/posts/b', value: post('b') },
    { op: 'add', path: '/log/0', value: 'added b' },
  ])
  deepEqual(replay(file), copy(db.data))

  // Destructuring, as with lowdb <= 7
  db.update(({ log }) => log.push('again'))
  deepEqual(db.data.log, ['added b', 'again'])
  db.close()
})

await test('update records array methods', () => {
  const file = tmp()
  const db = open(file, init(), { autoCompact: false })
  const last = (): unknown[] | undefined => lines(file).at(-1)?.ops

  db.update(({ log }) => {
    equal(log.push('a', 'b', 'c'), 3)
    equal(log.unshift('z'), 4)
  })
  deepEqual(last(), [
    { op: 'add', path: '/log/0', value: 'a' },
    { op: 'add', path: '/log/1', value: 'b' },
    { op: 'add', path: '/log/2', value: 'c' },
    { op: 'add', path: '/log/0', value: 'z' },
  ])
  deepEqual(db.data.log, ['z', 'a', 'b', 'c'])

  db.update(({ log }) => {
    equal(log.pop(), 'c')
    equal(log.shift(), 'z')
    deepEqual(log.splice(1, 1, 'x', 'y'), ['b'])
    log[0] = 'A'
    log[3] = 'end'
  })
  deepEqual(last(), [
    { op: 'remove', path: '/log/3' },
    { op: 'remove', path: '/log/0' },
    { op: 'remove', path: '/log/1' },
    { op: 'add', path: '/log/1', value: 'x' },
    { op: 'add', path: '/log/2', value: 'y' },
    { op: 'replace', path: '/log/0', value: 'A' },
    { op: 'add', path: '/log/3', value: 'end' },
  ])
  deepEqual(db.data.log, ['A', 'x', 'y', 'end'])

  // The whole array is written again
  db.update(({ log }) => {
    equal(
      log.sort((a, b) => b.localeCompare(a)),
      log,
    )
    log.reverse()
    log.length = 2
  })
  deepEqual(last(), [
    { op: 'replace', path: '/log', value: ['y', 'x', 'end', 'A'] },
    { op: 'replace', path: '/log', value: ['A', 'end', 'x', 'y'] },
    { op: 'remove', path: '/log/2' },
    { op: 'remove', path: '/log/2' },
  ])
  deepEqual(db.data.log, ['A', 'end'])

  // Empty arrays, and methods that only read
  db.update(({ list, log }) => {
    equal(list.pop(), undefined)
    equal(list.shift(), undefined)
    deepEqual(
      log.map((l) => l.toLowerCase()),
      ['a', 'end'],
    )
    deepEqual(log.slice().reverse(), ['end', 'A'])
  })
  equal(db.version, 4, 'nothing changed, nothing written')
  deepEqual(replay(file), copy(db.data))
  db.close()
})

await test('update follows an array item that moved', () => {
  const file = tmp()
  const db = open(file, init(), { autoCompact: false })
  db.update(
    ({ list }) => void list.push(post('one'), post('two'), post('three')),
  )
  db.update(({ list }) => {
    const two = list[1] as Post
    const three = list[2] as Post
    list.shift()
    two.views = 2
    list.reverse()
    three.tags.push('first')
  })
  deepEqual(lines(file).at(-1)?.ops.slice(1), [
    { op: 'replace', path: '/list/0/views', value: 2 },
    { op: 'replace', path: '/list', value: [post('three'), post('two', 2)] },
    { op: 'add', path: '/list/0/tags/0', value: 'first' },
  ])
  deepEqual(replay(file), copy(db.data))
  db.close()
})

await test('a failed update changes neither the file nor data', () => {
  const file = tmp()
  const schema: Schema<Data> = {
    '~standard': {
      validate: (value) =>
        (value as Data).log.length < 3
          ? { value: value as Data }
          : { issues: [{ message: 'too long', path: ['log'] }] },
    },
  }
  const db = open(file, init(), { schema })
  db.update(({ list, log }) => {
    list.push(post('one', 1), post('two', 2))
    log.push('x')
  })
  const before = readFileSync(file)
  const data = db.data
  const content = copy(db.data)
  const mess = (draft: Data): void => {
    draft.posts['b'] = post('b')
    delete draft.posts['a']
    draft.list.sort((a, b) => b.views - a.views)
    draft.list.splice(0, 1, post('three'), post('four'))
    ;(draft.list[1] as Post).tags.push('t')
    draft.list.length = 1
    draft.log.pop()
  }
  const unchanged = (): void => {
    deepEqual(readFileSync(file), before)
    equal(db.data, data)
    deepEqual(db.data, content)
    equal(db.version, 2)
  }

  throws(
    () =>
      db.update((draft) => {
        mess(draft)
        throw new Error('boom')
      }),
    /boom/,
  )
  unchanged()

  // The schema
  throws(
    () =>
      db.update((draft) => {
        mess(draft)
        draft.log.push('1', '2', '3')
      }),
    /update rejected, the result does not match the schema: \/log: too long/,
  )
  unchanged()

  // A value that was removed can no longer be changed
  throws(
    () =>
      db.update((draft) => {
        const a = draft.posts['a'] as Post
        delete draft.posts['a']
        a.views = 9
      }),
    /removed or replaced earlier in this update/,
  )
  unchanged()

  // Values that are not JSON, and holes
  const bad: ((draft: Data) => unknown)[] = [
    (draft) => (draft.posts['b'] = undefined as never),
    (draft) => (draft.posts['b'] = 1n as never),
    (draft) => (draft.log[5] = 'hole'),
    (draft) => delete draft.log[0],
    (draft) => (draft.log.length = 5),
    (draft) => draft.log.fill('x'),
    (draft) => Object.defineProperty(draft, 'x', { value: 1 }),
    (draft) => Object.freeze(draft.posts),
  ]
  for (const fn of bad) {
    throws(
      () =>
        db.update((draft) => {
          draft.log.push('applied first')
          fn(draft)
        }),
      TypeError,
      String(fn),
    )
    unchanged()
  }

  throws(() => db.update([] as never), /expects a function/)

  // Not synchronous
  throws(
    () =>
      db.update((async (draft: Data) => {
        draft.log.push('before await')
        await Promise.resolve()
      }) as never),
    /synchronous/,
  )
  unchanged()

  // The db itself cannot be used inside
  for (const fn of [
    () => db.update(() => undefined),
    () => db.compact(),
    () => db.close(),
  ]) {
    throws(() => db.update(fn), /inside db\.update/)
    unchanged()
  }

  // A draft is dead once update has returned
  let kept: Data | undefined
  db.update((draft) => {
    kept = draft
  })
  throws(() => kept?.log.push('late'), /after its db\.update/)
  throws(() => delete kept?.posts['a'], /after its db\.update/)
  unchanged()

  db.update(({ log }) => void log.push('still works'))
  equal(db.version, 3)
  db.close()
})

await test('update puts copies in the state', () => {
  const file = tmp()
  const db = open<Record<string, unknown>>(file, {}, { autoCompact: false })
  const mine = { at: new Date(0), gone: undefined, n: 1 }
  db.update((draft) => {
    draft['x'] = mine
    // A value of the draft: copied too, never shared
    draft['y'] = draft['x']
    ;(draft['x'] as typeof mine).n = 2
    draft['a/b~c'] = { 'd/e': 1 }
    ;(draft['a/b~c'] as Record<string, number>)['d/e'] = 2
  })
  mine.n = 99
  deepEqual(db.data, {
    x: { at: '1970-01-01T00:00:00.000Z', n: 2 },
    y: { at: '1970-01-01T00:00:00.000Z', n: 1 },
    'a/b~c': { 'd/e': 2 },
  })
  deepEqual(replay(file), copy(db.data))

  // Removed values are handed out as copies: changing one changes nothing
  db.update((draft) => {
    draft['list'] = [{ n: 1 }]
  })
  throws(
    () =>
      db.update((draft) => {
        const [removed] = (draft['list'] as { n: number }[]).splice(0, 1)
        ok(removed)
        removed.n = 2
        throw new Error('boom')
      }),
    /boom/,
  )
  const after: Record<string, unknown> = db.data
  deepEqual(after['list'], [{ n: 1 }])
  deepEqual(replay(file), copy(db.data))
  db.close()
})

await test('update works in memory and on a root that is an array', () => {
  const db = open<string[]>(':memory:', [])
  db.update((draft) => {
    draft.push('b', 'a')
    draft.sort()
  })
  deepEqual(db.data, ['a', 'b'])
  equal(db.version, 2)
  db.close()

  const file = tmp()
  const list = open<number[]>(file, [3, 1, 2], { autoCompact: false })
  list.update((draft) => void draft.sort((a, b) => a - b))
  deepEqual(lines(file)[1]?.ops, [
    { op: 'replace', path: '', value: [1, 2, 3] },
  ])
  deepEqual(replay(file), [1, 2, 3])
  list.close()
})

await test('update behaves like plain JavaScript, and the file replays to memory', () => {
  // Deterministic random numbers
  let seed = 42
  const rnd = (n: number): number => {
    seed = (seed * 1664525 + 1013904223) % 2 ** 32
    return seed % n
  }
  const key = (): string => `k${rnd(6)}`

  // A random change, applicable to a draft and to a plain object alike
  function change(): (d: Data) => void {
    const k = key()
    const n = rnd(100)
    const a = rnd(9) - 4
    const b = rnd(5) - 1
    const choices: ((d: Data) => void)[] = [
      (d) => (d.posts[k] = post(`p${n}`, n)),
      (d) => delete d.posts[k],
      (d) => {
        const p = d.posts[k]
        if (p) p.views += n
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
      (d) =>
        d.list.sort(
          (x, y) => x.views - y.views || x.title.localeCompare(y.title),
        ),
      (d) => d.list.reverse(),
      (d) => {
        const item = d.list[n % (d.list.length || 1)]
        d.list.shift()
        d.list.reverse()
        // Removed by the shift if it was the first one
        if (item && d.list.includes(item)) item.title = `moved ${n}`
      },
      (d) => {
        if (d.list.length > 2) d.list.length -= 2
      },
      (d) => {
        if (d.list.length > 0) d.list[n % d.list.length] = post(`r${n}`)
      },
      (d) => (d.list[d.list.length] = post(`e${n}`)),
      (d) => {
        if (d.posts[k]) d.list.push(d.posts[k] as Post)
      },
      (d) => d.log.push(`log ${n}`),
    ]
    return choices[rnd(choices.length)] as (d: Data) => void
  }

  const file = tmp()
  const db = open(file, init(), { autoCompact: false })
  let model = init()
  for (let i = 0; i < 400; i++) {
    const changes = Array.from({ length: 1 + rnd(4) }, change)
    const failing = rnd(10) === 0
    const next = structuredClone(model)
    for (const fn of changes) fn(next)

    if (failing) {
      throws(() =>
        db.update((draft) => {
          for (const fn of changes) fn(draft)
          throw new Error('boom')
        }),
      )
    } else {
      db.update((draft) => {
        for (const fn of changes) fn(draft)
      })
      model = next
    }
    deepEqual(copy(db.data), model, `update ${i}`)
    if (i % 20 === 0) deepEqual(replay(file), model, `replay ${i}`)
  }
  deepEqual(replay(file), model)
  ok(db.version > 200)
  db.close()

  const again = open(file, init())
  deepEqual(copy(again.data), model)
  again.close()
})
