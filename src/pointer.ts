// What the writer of the file (draft.ts) and its reader (patch.ts) must agree on

export type Container = Record<string, unknown> | unknown[];

export function isContainer(value: unknown): value is Container {
  return typeof value === "object" && value !== null;
}

/** An array index as the file writes it: no sign, no leading zero */
export function isIndex(key: string): boolean {
  return /^(0|[1-9]\d*)$/.test(key);
}

/** A key as a JSON Pointer (RFC 6901) token */
export function escape(key: string): string {
  // unescape() refuses it: the line could not be read back
  if (key === "__proto__") throw new TypeError('lowdb: "__proto__" cannot be used as a key');
  if (!key.includes("~") && !key.includes("/")) return key;
  return key.replace(/~/g, "~0").replace(/\//g, "~1");
}

/** A JSON Pointer token as a key */
export function unescape(token: string): string {
  return token.replace(/~1/g, "/").replace(/~0/g, "~");
}
