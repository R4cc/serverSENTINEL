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
  let leftCount = 0;
  for (const key in a) {
    if (!Object.prototype.hasOwnProperty.call(a, key)) continue;
    leftCount += 1;
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!sameJsonValue(a[key], b[key])) return false;
  }
  let rightCount = 0;
  for (const key in b) {
    if (Object.prototype.hasOwnProperty.call(b, key)) rightCount += 1;
  }
  return leftCount === rightCount;
}
