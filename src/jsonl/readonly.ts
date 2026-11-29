// A read-only view of a JSON value: reading goes through to the value, at any
// depth, and every way of changing it throws. The view is live: it shows the
// value as it is now, not as it was when the view was made.

const views = new WeakMap<object, object>()

function wrap(value: unknown): unknown {
  return typeof value === 'object' && value !== null ? readonly(value) : value
}

function refuse(): never {
  throw new TypeError(
    'lowdb: db.data is read-only. To change it: db.update((draft) => { draft.key = value })',
  )
}

const handler: ProxyHandler<object> = {
  get: (target, key) => wrap(Reflect.get(target, key)),
  // Without this, a descriptor would hand out the value itself
  getOwnPropertyDescriptor(target, key) {
    const desc = Reflect.getOwnPropertyDescriptor(target, key)
    if (desc !== undefined && 'value' in desc) desc.value = wrap(desc.value)
    return desc
  },
  set: refuse,
  defineProperty: refuse,
  deleteProperty: refuse,
  setPrototypeOf: refuse,
  // Object.freeze would otherwise lock the value itself before failing
  preventExtensions: refuse,
}

/** The same view is returned for the same value */
export function readonly<T extends object>(value: T): T {
  let view = views.get(value)
  if (view === undefined) {
    view = new Proxy(value, handler)
    views.set(value, view)
  }
  return view as T
}
