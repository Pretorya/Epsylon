/**
 * Combines detector fragments in memory (ADR-0004).
 * Nested plain objects merge key by key. Arrays and other values are replaced
 * by the later fragment, which owns that field.
 */

export function mergeFragments<T extends Record<string, unknown>>(
  ...fragments: readonly Record<string, unknown>[]
): T {
  return fragments.reduce<Record<string, unknown>>((acc, fragment) => {
    return mergeValue(acc, fragment) as Record<string, unknown>;
  }, {}) as T;
}

function mergeValue(left: unknown, right: unknown): unknown {
  if (isPlainObject(left) && isPlainObject(right)) {
    const merged: Record<string, unknown> = { ...left };
    for (const [key, value] of Object.entries(right)) {
      merged[key] = key in left ? mergeValue(left[key], value) : value;
    }
    return merged;
  }
  return right;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
