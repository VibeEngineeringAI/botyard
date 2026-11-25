import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Readme } from "./Readme.tsx";

describe("Readme (untrusted markdown)", () => {
  it("renders markdown but no raw HTML", async () => {
    const md = [
      "Plain **bold** text.",
      "",
      '<script>window.__pwned = true</script><img src="x" onerror="window.__pwned = true"><iframe src="https://evil.example"></iframe>',
      "",
      '<a href="https://evil.example" onclick="steal()">raw link</a>',
    ].join("\n");
    const { container } = render(<Readme markdown={md} />);
    expect(await screen.findByText("bold")).toBeTruthy();
    expect(container.querySelector("script, iframe, img, [onerror], [onclick]")).toBeNull();
    // Raw HTML survives only as inert text.
    expect(container.querySelector('[href*="evil.example"], [src*="evil.example"]')).toBeNull();
    expect(container.textContent).toContain("<script>");
    expect((window as unknown as { __pwned?: boolean }).__pwned).toBeUndefined();
  });

  it("opens links in a new tab without an opener and drops javascript: URLs", async () => {
    render(<Readme markdown={"[docs](https://example.com/docs) and [bad](javascript:alert(1))"} />);
    const link = await screen.findByRole("link", { name: "docs" });
    expect(link.getAttribute("href")).toBe("https://example.com/docs");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
    const bad = screen.queryByRole("link", { name: "bad" });
    expect(bad?.getAttribute("href") ?? "").not.toMatch(/^javascript:/i);
  });

  it("shows images as links instead of loading them", async () => {
    const { container } = render(<Readme markdown={"![diagram](https://tracker.example/pixel.png)"} />);
    const link = await screen.findByRole("link", { name: /diagram — image on tracker\.example/ });
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(container.querySelector("img")).toBeNull();
  });
});
