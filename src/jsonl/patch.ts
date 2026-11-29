// Replays the operations of a line of the file: the JSON Patch (RFC 6902)
// operations that db.update writes, "add", "remove" and "replace", over JSON
// Pointer (RFC 6901). The document is changed in place.

export class PatchError extends Error {
  /** Index of the failing operation in the `ops` array */
  readonly index: number
  /** The failing operation */
  readonly op: unknown

  constructor(index: number, op: unknown, reason: string) {
    super(`ops[${index}] ${show(op, 120)}: ${reason}`)
    this.name = 'PatchError'
    this.index = index
    this.op = op
  }
}

type Container = Record<string, unknown> | unknown[]

// Internal: a reason without the operation index, wrapped by applyPatch
class Fail extends Error {}

function isContainer(value: unknown): value is Container {
  return typeof value === 'object' && value !== null
}

function show(value: unknown, max = 80): string {
  const str = value === undefined ? 'undefined' : JSON.stringify(value)
  return str.length > max ? `${str.slice(0, max)}…` : str
}

function kind(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  if (typeof value === 'object') return 'an object'
  return `a ${typeof value}`
}

function tokens(pointer: unknown): string[] {
  if (typeof pointer !== 'string') {
    throw new Fail(`"path" must be a JSON Pointer string, got ${show(pointer)}`)
  }
  if (pointer === '') return []
  if (!pointer.startsWith('/')) {
    throw new Fail(
      `"path" must be a JSON Pointer starting with "/", got ${show(pointer)}`,
    )
  }
  return pointer
    .slice(1)
    .split('/')
    .map((raw) => {
      if (/~(?![01])/.test(raw)) {
        throw new Fail(
          'invalid escape in "path": "~" must be written "~0" and "/" must be written "~1"',
        )
      }
      const token = raw.replace(/~1/g, '/').replace(/~0/g, '~')
      if (token === '__proto__') {
        throw new Fail('"__proto__" is not allowed in "path"')
      }
      return token
    })
}

// Human-readable location of the first `depth` tokens
function at(path: string[], depth: number): string {
  if (depth === 0) return 'the document root'
  const escaped = path
    .slice(0, depth)
    .map((t) => t.replace(/~/g, '~0').replace(/\//g, '~1'))
  return `"/${escaped.join('/')}"`
}

function index(
  arr: unknown[],
  token: string,
  where: string,
  forAdd: boolean,
): number {
  if (token === '-' && forAdd) return arr.length
  if (!/^(0|[1-9]\d*)$/.test(token)) {
    throw new Fail(
      `${where} is an array, so ${show(token)} is not a valid index`,
    )
  }
  const i = Number(token)
  if (i > (forAdd ? arr.length : arr.length - 1)) {
    throw new Fail(
      `index ${i} is out of bounds at ${where} (length ${arr.length})`,
    )
  }
  return i
}

function missing(
  node: Record<string, unknown>,
  key: string,
  where: string,
): Fail {
  const keys = Object.keys(node)
  const list =
    keys.length === 0
      ? 'it is an empty object'
      : `existing keys: ${keys.slice(0, 10).join(', ')}${
          keys.length > 10 ? `, … (${keys.length} in total)` : ''
        }`
  return new Fail(`key ${show(key)} does not exist at ${where}; ${list}`)
}

function child(node: Container, key: string, where: string): unknown {
  if (Array.isArray(node)) return node[index(node, key, where, false)]
  if (!Object.hasOwn(node, key)) throw missing(node, key, where)
  return node[key]
}

// Walks to the parent of `path` (non-empty) and calls `leaf` with it
function edit(
  doc: unknown,
  path: string[],
  leaf: (parent: Container, key: string, where: string) => void,
): void {
  const last = path.length - 1
  let node = doc
  for (let depth = 0; ; depth++) {
    const where = at(path, depth)
    const key = path[depth] as string
    if (!isContainer(node)) {
      throw new Fail(`${where} is ${kind(node)}, not an object or array`)
    }
    if (depth === last) {
      leaf(node, key, where)
      return
    }
    node = child(node, key, where)
  }
}

function value(op: Record<string, unknown>): unknown {
  if (!Object.hasOwn(op, 'value') || op['value'] === undefined) {
    throw new Fail('missing "value"')
  }
  return op['value']
}

// Returns the document: a new one if the operation replaces the root
function applyOp(doc: unknown, op: unknown): unknown {
  if (!isContainer(op) || Array.isArray(op)) {
    throw new Fail('an operation must be an object')
  }
  const path = tokens(op['path'])

  switch (op['op']) {
    case 'add': {
      const added = value(op)
      if (path.length === 0) return added
      edit(doc, path, (parent, key, where) => {
        if (Array.isArray(parent)) {
          parent.splice(index(parent, key, where, true), 0, added)
        } else {
          parent[key] = added
        }
      })
      return doc
    }
    case 'replace': {
      const replacement = value(op)
      if (path.length === 0) return replacement
      edit(doc, path, (parent, key, where) => {
        if (Array.isArray(parent)) {
          parent[index(parent, key, where, false)] = replacement
        } else {
          if (!Object.hasOwn(parent, key)) throw missing(parent, key, where)
          parent[key] = replacement
        }
      })
      return doc
    }
    case 'remove':
      if (path.length === 0) {
        throw new Fail('the whole document cannot be removed')
      }
      edit(doc, path, (parent, key, where) => {
        if (Array.isArray(parent)) {
          parent.splice(index(parent, key, where, false), 1)
        } else {
          if (!Object.hasOwn(parent, key)) throw missing(parent, key, where)
          delete parent[key]
        }
      })
      return doc
    default:
      throw new Fail(
        `unknown op ${show(op['op'])}; expected "add", "remove" or "replace"`,
      )
  }
}

/**
 * Applies operations in order, changing `doc` in place, and returns the
 * document (a new one if an operation replaces the root). Throws PatchError
 * on the first operation that fails: `doc` is then half-changed.
 */
export function applyPatch(doc: unknown, ops: readonly unknown[]): unknown {
  let next = doc
  ops.forEach((op, i) => {
    try {
      next = applyOp(next, op)
    } catch (e) {
      if (e instanceof Fail) throw new PatchError(i, op, e.message)
      throw e
    }
  })
  return next
}
