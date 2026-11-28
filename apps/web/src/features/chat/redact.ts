/**
 * Display-side masking of secret-looking values in tool inputs and results. The server stores tool calls as the
 * model wrote them, so every view that prints them (the approval card, a finished call's Expand, a reload) masks
 * through here: the screen says a protected value is there, never what it is.
 *
 * Keys are matched on their end so `max_tokens` or `secret_name` stay visible while `apiKey`, `secret_key` or
 * `cookies` do not (`token` takes no plural: `max_tokens` is a count). Booleans under such keys
 * (`require_password: true`) are flags, not secrets, and stay visible.
 */
const protectedKey = /((password|passphrase|passwd|secret|(api|access|secret|private|signing)[_-]?key|authori[sz]ation|cookie|credential)s?|token|bearer|jwt)$/i;

export const hiddenValue = "(hidden)";

export function isProtected(key: string, value: unknown): boolean {
  return protectedKey.test(key) && typeof value !== "boolean";
}

/** A copy of `value` with every protected key's value (at any depth) replaced by `hiddenValue`. */
export function redactForDisplay(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactForDisplay);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, isProtected(k, v) ? hiddenValue : redactForDisplay(v)]));
  }
  return value;
}
