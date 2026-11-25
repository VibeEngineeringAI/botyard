/**
 * Expands `{{payload}}` and `{{payload.some.path}}` (also `{{ payload.items.0.id }}`)
 * in a prompt template. Objects are inserted as pretty JSON, missing paths as
 * an empty string. Anything that is not a `payload` reference is left as it is.
 * Inserted values are capped so a huge webhook body cannot blow up a prompt.
 */
export function expandTemplate(template: string, payload: unknown, maxValueChars = 20_000): string {
  return template.replace(/\{\{\s*payload((?:\.[A-Za-z0-9_$-]+)*)\s*\}\}/g, (_match, path: string) => {
    let value: unknown = payload;
    for (const segment of path.split(".").filter(Boolean)) {
      if (value === null || typeof value !== "object") return "";
      if (!Object.prototype.hasOwnProperty.call(value, segment)) return "";
      value = (value as Record<string, unknown>)[segment];
    }
    if (value === undefined || value === null) return "";
    const text = typeof value === "string" ? value : typeof value === "object" ? JSON.stringify(value, null, 2) : String(value);
    return text.length > maxValueChars ? `${text.slice(0, maxValueChars)}\n[truncated]` : text;
  });
}
