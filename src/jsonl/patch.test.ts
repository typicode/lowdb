import { deepEqual, equal, match, ok, throws } from 'node:assert/strict'
import test from 'node:test'

import { applyPatch, PatchError } from './patch.js'

// RFC 6902, Appendix A, for the operations the file uses
const rfc: [name: string, doc: unknown, ops: unknown[], expected: unknown][] = [
  [
    'A.1 add an object member',
    { foo: 'bar' },
    [{ op: 'add', path: '/baz', value: 'qux' }],
    { baz: 'qux', foo: 'bar' },
  ],
  [
    'A.2 add an array element',
    { foo: ['bar', 'baz'] },
    [{ op: 'add', path: '/foo/1', value: 'qux' }],
    { foo: ['bar', 'qux', 'baz'] },
  ],
  [
    'A.3 remove an object member',
    { baz: 'qux', foo: 'bar' },
    [{ op: 'remove', path: '/baz' }],
    { foo: 'bar' },
  ],
  [
    'A.4 remove an array element',
    { foo: ['bar', 'qux', 'baz'] },
    [{ op: 'remove', path: '/foo/1' }],
    { foo: ['bar', 'baz'] },
  ],
  [
    'A.5 replace a value',
    { baz: 'qux', foo: 'bar' },
    [{ op: 'replace', path: '/baz', value: 'boo' }],
    { baz: 'boo', foo: 'bar' },
  ],
  [
    'A.10 add a nested member object',
    { foo: 'bar' },
    [{ op: 'add', path: '/child', value: { grandchild: {} } }],
    { foo: 'bar', child: { grandchild: {} } },
  ],
  [
    'A.11 ignore unrecognized elements',
    { foo: 'bar' },
    [{ op: 'add', path: '/baz', value: 'qux', xyz: 123 }],
    { foo: 'bar', baz: 'qux' },
  ],
  [
    'A.14 ~ escape ordering',
    { '/': 9, '~1': 10 },
    [{ op: 'replace', path: '/~01', value: 11 }],
    { '/': 9, '~1': 11 },
  ],
  [
    'A.16 add an array value',
    { foo: ['bar'] },
    [{ op: 'add', path: '/foo/-', value: ['abc', 'def'] }],
    { foo: ['bar', ['abc', 'def']] },
  ],
  [
    'replace the whole document',
    { a: 1 },
    [{ op: 'replace', path: '', value: [1, 2] }],
    [1, 2],
  ],
]

const failing: [name: string, doc: unknown, ops: unknown[], msg: RegExp][] = [
  [
    'A.12 add to a nonexistent target',
    { foo: 'bar' },
    [{ op: 'add', path: '/baz/bat', value: 'qux' }],
    /key "baz" does not exist at the document root; existing keys: foo/,
  ],
  [
    'replace a missing key',
    { tasks: { t1: {}, t2: {} } },
    [{ op: 'replace', path: '/tasks/t9', value: 1 }],
    /key "t9" does not exist at "\/tasks"; existing keys: t1, t2/,
  ],
  [
    'remove a missing key',
    { a: {} },
    [{ op: 'remove', path: '/a/b' }],
    /key "b" does not exist at "\/a"; it is an empty object/,
  ],
  [
    'index out of bounds',
    { list: [1, 2] },
    [{ op: 'add', path: '/list/3', value: 3 }],
    /index 3 is out of bounds at "\/list" \(length 2\)/,
  ],
  [
    'invalid index',
    { list: [1, 2] },
    [{ op: 'replace', path: '/list/01', value: 3 }],
    /"\/list" is an array, so "01" is not a valid index/,
  ],
  [
    '"-" outside of add',
    { list: [1, 2] },
    [{ op: 'remove', path: '/list/-' }],
    /"\/list" is an array, so "-" is not a valid index/,
  ],
  [
    'through a primitive',
    { a: 1 },
    [{ op: 'add', path: '/a/b', value: 1 }],
    /"\/a" is a number, not an object or array/,
  ],
  [
    'path without leading slash',
    { posts: [] },
    [{ op: 'add', path: 'posts', value: 1 }],
    /"path" must be a JSON Pointer starting with "\/", got "posts"/,
  ],
  ['missing value', {}, [{ op: 'add', path: '/a' }], /missing "value"/],
  [
    'unknown op',
    {},
    [{ op: 'set', path: '/a', value: 1 }],
    /unknown op "set"; expected "add", "remove"/,
  ],
  [
    'remove the whole document',
    {},
    [{ op: 'remove', path: '' }],
    /the whole document cannot be removed/,
  ],
  [
    '__proto__',
    {},
    [{ op: 'add', path: '/__proto__/polluted', value: true }],
    /"__proto__" is not allowed/,
  ],
]

await test('applyPatch follows RFC 6902', () => {
  for (const [name, doc, ops, expected] of rfc) {
    deepEqual(applyPatch(structuredClone(doc), ops), expected, name)
  }
})

await test('applyPatch errors name the operation and the reason', () => {
  for (const [name, doc, ops, msg] of failing) {
    const before = structuredClone(doc)
    throws(
      () => applyPatch(doc, ops),
      (e: unknown) => {
        ok(e instanceof PatchError, name)
        equal(e.index, 0, name)
        deepEqual(e.op, ops[0], name)
        match(e.message, msg, name)
        match(e.message, /^ops\[0\] \{/, name)
        return true
      },
    )
    deepEqual(doc, before, `${name}: input must not change`)
  }
})

await test('applyPatch never touches Object.prototype', () => {
  applyPatch({}, [
    { op: 'add', path: '/constructor', value: { prototype: { polluted: 1 } } },
    { op: 'add', path: '/toString', value: 'x' },
  ])
  equal(({} as Record<string, unknown>)['polluted'], undefined)
  equal(typeof {}.toString, 'function')
})
