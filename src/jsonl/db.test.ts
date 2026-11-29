import { deepEqual, equal, ok, throws } from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import test from 'node:test'

import { temporaryDirectory } from 'tempy'

import { open, Schema } from './db.js'

type Task = { title: string; status: 'todo' | 'done' }
type Data = { tasks: Record<string, Task>; log: string[] }

const init: Data = { tasks: {}, log: [] }

function tmp(): string {
  return path.join(temporaryDirectory(), 'db.jsonl')
}

type FileLine = { v: number; ts?: string; ops: unknown[] }

function lines(file: string): FileLine[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as FileLine)
}

const addT1 = (draft: Data): void => {
  draft.tasks['t1'] = { title: 'a', status: 'todo' }
}
const setT1 = (status: string) => (draft: Data) => {
  ;(draft.tasks['t1'] as Task).status = status as Task['status']
}

// A copy that can be changed (structuredClone refuses a proxy)
function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

await test('creates, updates and reloads', () => {
  const file = tmp()
  const db = open(file, init)
  equal(db.version, 1)
  deepEqual(db.data, init)

  db.update(addT1)
  db.update((draft) => {
    setT1('done')(draft)
    draft.log.push('t1 done')
  })
  equal(db.version, 3)
  equal(db.data.tasks['t1']?.status, 'done')

  const written = lines(file)
  deepEqual(
    written.map((l) => l.v),
    [1, 2, 3],
  )
  deepEqual(written[0]?.ops, [{ op: 'replace', path: '', value: init }])
  ok(readFileSync(file, 'utf8').endsWith('\n'))

  const expected = copy(db.data)
  db.close()

  // init is ignored when the file exists
  const again = open(file, { tasks: {}, log: ['ignored'] })
  equal(again.version, 3)
  deepEqual(again.data, expected)
  again.close()
})

await test('data is read-only and live', () => {
  const file = tmp()
  const db = open(file, init)
  db.update((draft) => {
    addT1(draft)
    draft.log = ['x', 'a']
  })
  const data = db.data as Data
  const t1 = data.tasks['t1'] as Task
  const before = readFileSync(file)
  const content = copy(data)

  // Every way of changing it throws, at any depth
  const changes: (() => unknown)[] = [
    () => ((db as unknown as { data: Data }).data = init),
    () => (data.log = []),
    () => data.log.push('y'),
    () => data.log.sort(),
    () => (data.log.length = 0),
    () => (data.tasks['t2'] = { title: 'b', status: 'todo' }),
    () => (t1.status = 'done'),
    () => delete data.tasks['t1'],
    () => Object.assign(t1, { status: 'done' }),
    () => Object.defineProperty(t1, 'status', { value: 'done' }),
    () => void Object.setPrototypeOf(t1, null),
    () => Object.freeze(data.tasks),
    // Values reached another way are read-only too
    () => ((Object.values(data.tasks)[0] as Task).status = 'done'),
    () => {
      const desc = Object.getOwnPropertyDescriptor(data.tasks, 't1')
      ;(desc?.value as Task).status = 'done'
    },
  ]
  for (const change of changes) throws(change, TypeError, String(change))
  throws(() => (t1.status = 'done'), /db\.data is read-only.*db\.update/)
  deepEqual(db.data, content)
  deepEqual(readFileSync(file), before)

  // Reading is plain JavaScript
  equal(data.tasks['t1']?.title, 'a')
  ok(Array.isArray(data.log))
  deepEqual(Object.keys(data.tasks), ['t1'])
  deepEqual(
    Object.values(data.tasks).filter((t) => t.status === 'todo'),
    [{ title: 'a', status: 'todo' }],
  )
  deepEqual([...data.log, 'y'], ['x', 'a', 'y'])
  equal(JSON.stringify(data), JSON.stringify(content))

  // Live: what was read before an update shows the state after it
  db.update(setT1('done'))
  equal(db.data, data)
  equal(db.data.tasks['t1'], t1)
  equal(t1.status, 'done')
  db.close()
})

await test(':memory: behaves the same and writes no file', () => {
  const cwd = readdirSync('.')
  const schema: Schema<Data> = {
    '~standard': {
      validate: (value) =>
        Array.isArray((value as Data).log)
          ? { value: value as Data }
          : { issues: [{ message: 'log must be an array', path: ['log'] }] },
    },
  }
  const db = open(':memory:', init, { schema, fsync: true })
  // Several at once, each with its own data
  const other = open(':memory:', init, { fsync: 'everysec' })

  db.update(addT1)
  equal(db.version, 2)
  deepEqual(db.data, { tasks: { t1: { title: 'a', status: 'todo' } }, log: [] })
  deepEqual(other.data, init)
  deepEqual(init, { tasks: {}, log: [] })

  // A failed update and a schema violation leave data as it was
  throws(
    () =>
      db.update((draft) => {
        draft.log.push('applied first')
        throw new Error('boom')
      }),
    /boom/,
  )
  throws(
    () =>
      db.update((draft) => {
        draft.log = 1 as never
      }),
    /log must be an array/,
  )
  throws(() => (db.data as Data).log.push('x'), TypeError)
  deepEqual(db.data.log, [])
  equal(db.version, 2)

  db.compact()
  db.close()
  other.close()
  throws(() => db.update(addT1), /closed/)
  deepEqual(readdirSync('.'), cwd)
})

await test('data can be a primitive or an array', () => {
  const db = open(tmp(), 1)
  equal(db.data, 1)
  db.close()

  const list = open<string[]>(tmp(), ['a'])
  throws(() => (list.data as string[]).push('b'), TypeError)
  list.update((draft) => void draft.push('b'))
  deepEqual(list.data, ['a', 'b'])
  list.close()
})

await test('memory is exactly what the file replays to', () => {
  const file = tmp()
  const db = open<Record<string, unknown>>(file, {})
  const value = { at: new Date(0), gone: undefined, n: 1 }
  db.update((draft) => {
    draft['x'] = value
  })
  deepEqual(db.data, { x: { at: '1970-01-01T00:00:00.000Z', n: 1 } })
  // The caller's object is not kept
  value.n = 2
  deepEqual(db.data['x'], { at: '1970-01-01T00:00:00.000Z', n: 1 })
  const expected = copy(db.data)
  db.close()

  const again = open(file, {})
  deepEqual(again.data, expected)
  again.close()
})

await test('a write cut at any byte of the last line is dropped', () => {
  const file = tmp()
  const db = open(file, init)
  db.update(addT1)
  const committed = readFileSync(file)
  const expected = copy(db.data)
  db.update((draft) => void draft.log.push('é — last line'))
  const full = readFileSync(file)
  const expectedFull = copy(db.data)
  db.close()

  // Every possible crash point: from "nothing written" to "all but the \n"
  for (let size = committed.length; size < full.length; size++) {
    const copy = tmp()
    writeFileSync(copy, full.subarray(0, size))
    const recovered = open(copy, init)

    if (size === full.length - 1) {
      // Complete JSON, only the newline is missing: the line counts
      equal(recovered.version, 3)
      deepEqual(recovered.data, expectedFull)
      deepEqual(readFileSync(copy), full)
    } else {
      equal(recovered.version, 2, `cut at byte ${size}`)
      deepEqual(recovered.data, expected)
      deepEqual(readFileSync(copy), committed)
    }

    // And the file is appendable again
    recovered.update((draft) => void draft.log.push('after crash'))
    recovered.close()
    const reopened = open(copy, init)
    equal(reopened.data.log.at(-1), 'after crash')
    reopened.close()
  }
})

await test('a tail of zeros or garbage left by a power cut is dropped', () => {
  for (const garbage of [Buffer.alloc(4096), Buffer.from('{"v":3,"op\0\0')]) {
    const file = tmp()
    const db = open(file, init, { autoCompact: false })
    db.update(addT1)
    const expected = copy(db.data)
    const committed = readFileSync(file)
    db.close()

    appendFileSync(file, garbage)
    const recovered = open(file, init)
    equal(recovered.version, 2)
    deepEqual(recovered.data, expected)
    deepEqual(readFileSync(file), committed)
    recovered.close()
  }
})

await test('damage that is not a cut last line is reported, not repaired', () => {
  const make = (): { file: string; text: string } => {
    const file = tmp()
    const db = open(file, init, { autoCompact: false })
    db.update(addT1)
    db.update((draft) => void draft.log.push('x'))
    db.close()
    return { file, text: readFileSync(file, 'utf8') }
  }
  const cases: [name: string, edit: (l: string[]) => string[], msg: RegExp][] =
    [
      ['invalid middle line', (l) => [l[0]!, '{"v":2,"op', l[2]!], /line 2/],
      [
        'missing line',
        (l) => [l[0]!, l[2]!],
        /line 2: expected "v":2, found "v":3/,
      ],
      [
        'duplicated line',
        (l) => [l[0]!, l[1]!, l[1]!, l[2]!],
        /line 3: expected "v":3/,
      ],
      ['invalid last line with a newline', (l) => [...l, 'garbage'], /line 4/],
      [
        'patch that does not apply',
        (l) => [
          l[0]!,
          l[2]!.replace('"v":3', '"v":2').replace('/log/0', '/nope/0'),
        ],
        /line 2: ops\[0\]/,
      ],
      ['no valid line at all', () => ['{"v":1,"ops":[{"op":"repl'], /line 1/],
    ]

  for (const [name, edit, msg] of cases) {
    const { file, text } = make()
    const damaged = `${edit(text.trimEnd().split('\n')).join('\n')}\n`
    writeFileSync(
      file,
      name === 'no valid line at all' ? damaged.trimEnd() : damaged,
    )
    const before = readFileSync(file)
    throws(() => open(file, init), msg, name)
    throws(() => open(file, init), /is corrupt at line/, name)
    deepEqual(readFileSync(file), before, `${name}: file must be left as is`)
  }
})

await test('an empty or blank file is initialised', () => {
  for (const content of ['', '\n\n  \n']) {
    const file = tmp()
    writeFileSync(file, content)
    const db = open(file, init)
    equal(db.version, 1)
    deepEqual(db.data, init)
    equal(lines(file).length, 1)
    db.close()
  }
})

await test('compact keeps state and version in a single line', () => {
  const file = tmp()
  const db = open(file, init)
  for (let i = 0; i < 50; i++) {
    db.update((draft) => void draft.log.push(`entry ${i}`))
  }
  const expected = copy(db.data)
  equal(lines(file).length, 51)

  db.compact()
  equal(db.version, 51)
  equal(db.data.log.length, 50)
  deepEqual(lines(file).length, 1)
  deepEqual(lines(file)[0]?.v, 51)
  deepEqual(readdirSync(path.dirname(file)), ['db.jsonl'])

  db.update((draft) => void draft.log.push('after'))
  equal(db.version, 52)
  db.close()

  const again = open(file, init)
  equal(again.version, 52)
  deepEqual(again.data, { ...expected, log: [...expected.log, 'after'] })
  again.close()
})

await test('compacts by itself once the log outgrows the snapshot', () => {
  const file = tmp()
  const db = open<{ n: number; blob: string }>(file, { n: 0, blob: '' })
  const blob = 'x'.repeat(64 * 1024)
  let compactions = 0
  let previous = 1
  for (let i = 1; i <= 40; i++) {
    db.update((draft) => {
      draft.n = i
      draft.blob = blob
    })
    const count = lines(file).length
    if (count < previous) compactions++
    previous = count
  }
  ok(compactions >= 1, 'expected at least one automatic compaction')
  equal(db.version, 41)
  db.close()

  const again = open(file, { n: 0, blob: '' })
  equal(again.data.n, 40)
  equal(again.version, 41)
  again.close()

  // Disabled: every update is kept
  const kept = tmp()
  const full = open(kept, { n: 0, blob: '' }, { autoCompact: false })
  for (let i = 1; i <= 40; i++) {
    full.update((draft) => {
      draft.blob = blob
    })
  }
  equal(lines(kept).length, 41)
  full.close()
})

await test('close leaves a single line holding the state', () => {
  const file = tmp()
  const db = open(file, init)
  db.update(addT1)
  db.update((draft) => void draft.log.push('x'))
  const expected = copy(db.data)
  equal(lines(file).length, 3)
  db.close()

  deepEqual(lines(file), [
    {
      v: 3,
      ts: lines(file)[0]?.ts,
      ops: [{ op: 'replace', path: '', value: expected }],
    },
  ])
  deepEqual(readdirSync(path.dirname(file)), ['db.jsonl'])

  // Nothing was changed: the file is not rewritten
  const { ino } = statSync(file)
  const again = open(file, init)
  equal(again.version, 3)
  deepEqual(again.data, expected)
  again.close()
  equal(statSync(file).ino, ino)

  // Same for a line that only lacked its newline
  const text = readFileSync(file, 'utf8')
  writeFileSync(file, text.trimEnd())
  const { ino: ino2 } = statSync(file)
  open(file, init).close()
  equal(statSync(file).ino, ino2)
  equal(readFileSync(file, 'utf8'), text)

  // The version goes on from there
  const more = open(file, init)
  more.update((draft) => void draft.log.push('y'))
  equal(more.version, 4)
  more.close()
  deepEqual(
    lines(file).map((l) => l.v),
    [4],
  )

  // autoCompact: false leaves the log as it is
  const kept = open(file, init, { autoCompact: false })
  kept.update((draft) => void draft.log.push('z'))
  kept.close()
  deepEqual(
    lines(file).map((l) => l.v),
    [4, 5],
  )

  // It cannot be rewritten: close does not throw and the log is intact
  const stuck = open(file, init)
  stuck.update((draft) => void draft.log.push('w'))
  const before = readFileSync(file)
  mkdirSync(`${file}.tmp`)
  stuck.close()
  deepEqual(readFileSync(file), before)
  const last = open(file, init, { autoCompact: false })
  deepEqual(last.data.log, ['x', 'y', 'z', 'w'])
  last.close()
})

await test('a second writer is detected', () => {
  const file = tmp()
  const db = open(file, init)

  // Same process
  throws(() => open(file, init), /already open in this process/)
  throws(() => open(path.relative(process.cwd(), file), init), /already open/)

  // Something else appends to the file
  db.update(addT1)
  appendFileSync(
    file,
    '{"v":3,"ops":[{"op":"add","path":"/log/-","value":"x"}]}\n',
  )
  const before = readFileSync(file)
  throws(
    () => db.update((draft) => void draft.log.push('not written')),
    /was changed by something else while open/,
  )
  deepEqual(db.data.log, [], 'memory is rolled back when the write is refused')
  equal(db.version, 2)
  throws(() => db.compact(), /was changed by something else while open/)
  deepEqual(readFileSync(file), before)
  db.close()

  // After close, the file can be opened again and has both writes
  const again = open(file, init)
  equal(again.version, 3)
  deepEqual(again.data.log, ['x'])
  again.close()
})

await test('close and Symbol.dispose', () => {
  const file = tmp()
  const db = open(file, init)
  db.update(addT1)
  db[Symbol.dispose]()
  db.close()
  throws(() => db.update(addT1), /is closed.*using db = open/)
  throws(() => db.compact(), /is closed/)
  // Still readable
  equal(db.version, 2)
  equal(db.data.tasks['t1']?.title, 'a')
})

await test('schema rejects an update before anything is written', () => {
  // A minimal Standard Schema, as zod or valibot would provide
  const schema: Schema<Data> = {
    '~standard': {
      validate(value) {
        const data = value as Data
        const issues = Object.entries(data.tasks)
          .filter(([, t]) => t.status !== 'todo' && t.status !== 'done')
          .map(([id]) => ({
            message: 'expected "todo" or "done"',
            path: ['tasks', id, 'status'],
          }))
        return issues.length ? { issues } : { value: data }
      },
    },
  }
  const file = tmp()
  const db = open(file, init, { schema })
  db.update(addT1)
  const before = readFileSync(file)

  throws(
    () => db.update(setT1('doing')),
    /update rejected, the result does not match the schema: \/tasks\/t1\/status: expected "todo" or "done"/,
  )
  deepEqual(readFileSync(file), before)
  equal(db.data.tasks['t1']?.status, 'todo')
  db.close()

  // Existing content and init are checked too
  appendFileSync(
    file,
    '{"v":3,"ops":[{"op":"replace","path":"/tasks/t1/status","value":"doing"}]}\n',
  )
  throws(() => open(file, init, { schema }), /does not match the schema/)
  throws(
    () =>
      open(
        tmp(),
        {
          tasks: { t1: { title: 'a', status: 'x' } },
          log: [],
        } as unknown as Data,
        { schema },
      ),
    /init does not match the schema/,
  )
})

await test('the removed lowdb <= 7 methods point to update', () => {
  const db = open(tmp(), init) as unknown as Record<string, () => void>
  for (const name of ['read', 'write']) {
    throws(() => db[name]?.(), /no longer exists.*db\.update/)
  }
  ;(db as unknown as { close: () => void }).close()
})

await test('fsync option and leftover temp file', () => {
  const file = tmp()
  // A temp file left by a compaction interrupted by a crash is harmless
  writeFileSync(`${file}.tmp`, 'leftover')
  const db = open(file, init, { fsync: true })
  db.update(addT1)
  db.compact()
  ok(!existsSync(`${file}.tmp`))
  equal(db.version, 2)
  db.close()
})

await test('fsync modes', (t) => {
  // Count fsyncs: background ones (fs.fsync) and blocking ones (fs.fsyncSync)
  let background = 0
  let blocking = 0
  let failing = false
  const fsyncSync = fs.fsyncSync
  t.mock.method(fs, 'fsync', (_fd: number, cb: (e: Error | null) => void) => {
    background++
    cb(failing ? new Error('EIO') : null)
  })
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    blocking++
    fsyncSync(fd)
  })
  syncBuiltinESMExports()
  // The installed @types/node still describes the older enable(['setInterval'])
  t.mock.timers.enable({ apis: ['setInterval'] } as never)
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  const second = (): void => t.mock.timers.tick(1000)
  const add = (
    db: { update: (fn: (draft: Data) => void) => void },
    value: string,
  ): void => db.update((draft) => void draft.log.push(value))

  // false: never
  // (autoCompact: false, so that close does not rewrite the file)
  let db = open(tmp(), init, { autoCompact: false })
  let before = blocking
  add(db, 'a')
  second()
  db.close()
  equal(background, 0)
  equal(blocking, before)

  // true: after every update, blocking
  db = open(tmp(), init, { fsync: true, autoCompact: false })
  before = blocking
  add(db, 'a')
  add(db, 'b')
  equal(blocking, before + 2)
  second()
  db.close()
  equal(background, 0)
  equal(blocking, before + 2)

  // 'everysec'
  const file = tmp()
  db = open(file, init, { fsync: 'everysec', autoCompact: false })
  before = blocking
  second()
  equal(background, 0, 'nothing written yet')

  add(db, 'a')
  add(db, 'b')
  equal(background, 0, 'an update does not sync by itself')
  equal(blocking, before, 'and never blocks on the disk')
  second()
  equal(background, 1, 'one fsync for both updates')
  second()
  equal(background, 1, 'idle: nothing to sync')

  add(db, 'c')
  t.mock.timers.tick(999)
  equal(background, 1)
  t.mock.timers.tick(1)
  equal(background, 2)

  // A failed fsync is tried again at the next tick
  failing = true
  add(db, 'd')
  second()
  equal(background, 3)
  failing = false
  second()
  equal(background, 4)
  second()
  equal(background, 4)

  // A compaction fsyncs the new file itself
  add(db, 'e')
  db.compact()
  second()
  equal(background, 4)

  // close forces what is pending to disk; with nothing pending it does not
  add(db, 'f')
  before = blocking
  db.close()
  equal(blocking, before + 1)
  second()
  equal(background, 4, 'no timer left after close')

  db = open(file, init, { fsync: 'everysec', autoCompact: false })
  deepEqual(db.data.log, ['a', 'b', 'c', 'd', 'e', 'f'])
  before = blocking
  db.close()
  equal(blocking, before)

  // close rewrites the file: the new file is forced to disk, whatever fsync is
  for (const mode of [false, 'everysec', true] as const) {
    db = open(file, init, { fsync: mode })
    add(db, 'g')
    before = blocking
    db.close()
    ok(blocking > before, `fsync: ${mode}`)
    equal(lines(file).length, 1)
  }

  throws(
    () => open(tmp(), init, { fsync: 'always' as never }),
    /fsync must be false, true or 'everysec', got "always"/,
  )
})

await test('the file must be named .jsonl', () => {
  const dir = path.dirname(tmp())
  for (const name of ['db', 'db.json', 'db.txt', 'db.ndjson']) {
    throws(
      () => open(path.join(dir, name), {}),
      /the file name must end with \.jsonl, got ".*"\. To start from an existing JSON file/,
      name,
    )
  }
  deepEqual(readdirSync(dir), [])

  // The way the error suggests to start from an existing JSON file
  const json = path.join(dir, 'db.json')
  writeFileSync(json, '{\n  "posts": [{ "id": 1 }]\n}\n')
  const db = open(
    path.join(dir, 'DB.JSONL'),
    JSON.parse(readFileSync(json, 'utf8')) as { posts: { id: number }[] },
  )
  equal(db.data.posts[0]?.id, 1)
  db.close()
})

await test('a process that ends without close() leaves a closed file', () => {
  const run = (file: string, end: string): number | null => {
    const code = `
      import { open } from ${JSON.stringify(
        new URL('./db.ts', import.meta.url),
      )}
      const db = open(process.argv[1], { n: 0 })
      db.update((draft) => { draft.n = 1 })
      db.update((draft) => { draft.n = 2 })
      ${end}
    `
    return spawnSync(
      process.execPath,
      ['--import', 'tsx/esm', '--input-type=module', '-e', code, file],
      { stdio: 'ignore' },
    ).status
  }
  const state = [{ op: 'replace', path: '', value: { n: 2 } }]

  // Ends by itself, calls process.exit, or throws
  for (const [end, status] of [
    ['', 0],
    ['process.exit(3)', 3],
    ['throw new Error("uncaught")', 1],
  ] as const) {
    const file = tmp()
    equal(run(file, end), status, end)
    deepEqual(
      lines(file).map((l) => [l.v, l.ops]),
      [[3, state]],
      end,
    )
  }

  // Killed: nothing runs, the file is still a log, and nothing is lost
  const file = tmp()
  run(file, 'process.kill(process.pid, "SIGKILL")')
  equal(lines(file).length, 3)
  const db = open(file, { n: 0 })
  deepEqual(db.data, { n: 2 })
  db.close()
})
