/**
 * Structural equality for JSON-shaped API payloads so periodic polls that return identical data
 * keep the existing object reference and avoid unnecessary React re-renders.
 */
export function sameJsonValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null || typeof left !== "object") {
    return false;
  }
  const leftIsArray = Array.isArray(left);
  if (leftIsArray !== Array.isArray(right)) return false;
  if (leftIsArray) {
    const a = left as unknown[];
    const b = right as unknown[];
    if (a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (!sameJsonValue(a[index], b[index])) return false;
    }
    return true;
  }
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!sameJsonValue(a[key], b[key])) return false;
  }
  return true;
}
