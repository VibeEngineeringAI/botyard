import { expect, it } from "vitest";
import { expandTemplate } from "./template.ts";

it("expands payload references", () => {
  const payload = { action: "opened", issue: { number: 7, labels: [{ name: "bug" }] }, constructor: "x" };
  expect(expandTemplate("Issue {{payload.issue.number}} was {{ payload.action }}", payload)).toBe("Issue 7 was opened");
  expect(expandTemplate("{{payload.issue.labels.0.name}}", payload)).toBe("bug");
  expect(expandTemplate("[{{payload.missing.deep}}]", payload)).toBe("[]");
  expect(expandTemplate("[{{payload.toString}}]", payload)).toBe("[]");
  expect(expandTemplate("{{payload}}", "plain text")).toBe("plain text");
  expect(expandTemplate("{{payload.issue}}", payload)).toContain('"number": 7');
  expect(expandTemplate("{{other}} {{payload.action}}", payload)).toBe("{{other}} opened");
  expect(expandTemplate("{{payload}}", "x".repeat(50), 10)).toBe(`${"x".repeat(10)}\n[truncated]`);
});
