import { describe, expect, it } from "vitest";
import { snapshotScale, snapshotSvg } from "./snapshot.ts";

const doc =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'">' +
  "<style>:root{--chart-1:#2f5bea}.k>b{color:var(--chart-1)}</style><script>parent.postMessage(1,'*')</script></head>" +
  '<body><div class="k">p95 <b>1,340 ms</b> &amp; &lt;more&gt;</div><svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="var(--chart-1)"/></svg><br></body></html>';

describe("snapshotSvg", () => {
  const svg = snapshotSvg(doc, 480, 300);
  const parsed = new DOMParser().parseFromString(svg, "image/svg+xml");

  it("is well-formed SVG of the requested size, with the page as XHTML inside", () => {
    expect(parsed.querySelector("parsererror")).toBeNull();
    const root = parsed.documentElement;
    expect(root.getAttribute("width")).toBe("480");
    expect(root.getAttribute("height")).toBe("300");
    const html = root.querySelector("foreignObject > html")!;
    expect(html.namespaceURI).toBe("http://www.w3.org/1999/xhtml");
    expect(html.querySelector("style")!.textContent).toContain(".k>b{color:var(--chart-1)}");
    expect(html.querySelector("div")!.textContent).toBe("p95 1,340 ms & <more>");
    expect(html.querySelector("svg")!.namespaceURI).toBe("http://www.w3.org/2000/svg");
  });

  it("leaves out the frame's script and policy", () => {
    expect(svg).not.toContain("<script");
    expect(svg).not.toContain("postMessage");
    expect(svg).not.toContain("<meta");
  });
});

describe("snapshotScale", () => {
  it("is at least 2 and at most 3 for an ordinary page", () => {
    expect(snapshotScale(600, 400, 1)).toBe(2);
    expect(snapshotScale(600, 400, 2.5)).toBe(2.5);
    expect(snapshotScale(600, 400, 4)).toBe(3);
  });
  it("shrinks to keep a tall page within what a canvas allows", () => {
    const scale = snapshotScale(1200, 2000, 3);
    expect(scale).toBeLessThan(3);
    expect(1200 * 2000 * scale * scale).toBeLessThanOrEqual(16_000_000);
  });
});
