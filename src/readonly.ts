// A read-only view of a JSON value: reading goes through to the value, at any
// depth, and every way of changing it throws. The view is live: it shows the
// value as it is now, not as it was when the view was made.

export type DeepReadonly<T> = T extends (infer U)[]
  ? ReadonlyArray<DeepReadonly<U>>
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

const views = new WeakMap<object, object>();

function refuse(): never {
  throw new TypeError(
    "lowdb: db.data is read-only. To change it: db.update((draft) => { draft.key = value })",
  );
}

const handler: ProxyHandler<object> = {
  get: (target, key) => readonly(Reflect.get(target, key)),
  // Without this, a descriptor would hand out the value itself
  getOwnPropertyDescriptor(target, key) {
    const desc = Reflect.getOwnPropertyDescriptor(target, key);
    if (desc !== undefined && "value" in desc) desc.value = readonly(desc.value);
    return desc;
  },
  set: refuse,
  defineProperty: refuse,
  deleteProperty: refuse,
  setPrototypeOf: refuse,
  // Object.freeze would otherwise lock the value itself before failing
  preventExtensions: refuse,
};

/**
 * The read-only view of an object or array, always the same one for the same
 * value. Any other value is returned as it is.
 */
export function readonly<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  let view = views.get(value);
  if (view === undefined) {
    view = new Proxy(value, handler);
    views.set(value, view);
  }
  return view as T;
}
