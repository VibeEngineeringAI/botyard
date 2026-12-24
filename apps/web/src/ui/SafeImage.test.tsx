import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { ImageInsideLink, SafeImage } from "./SafeImage.tsx";

const pixel = "data:image/png;base64,iVBORw0KGgo=";

it("loads a carried picture lazily and decodes it off the main thread, with its size when known", () => {
  render(<SafeImage src={pixel} alt="Chart" width={400} height={200} />);
  const img = screen.getByRole("img", { name: "Chart" });
  expect(img.getAttribute("loading")).toBe("lazy");
  expect(img.getAttribute("decoding")).toBe("async");
  expect(img.getAttribute("width")).toBe("400");
  expect(img.getAttribute("height")).toBe("200");
  expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
});

it("leaves the size to the picture when it is not known, inside a link too", () => {
  render(<ImageInsideLink value={true}><SafeImage src={pixel} alt="Logo" /></ImageInsideLink>);
  const img = screen.getByRole("img", { name: "Logo" });
  expect(img.getAttribute("loading")).toBe("lazy");
  expect(img.hasAttribute("width")).toBe(false);
  expect(img.hasAttribute("height")).toBe(false);
});

it("still never fetches a picture from another host by itself", () => {
  render(<SafeImage src="https://tracker.invalid/p.png" alt="Pixel" />);
  expect(screen.queryByRole("img")).toBeNull();
  expect(screen.getByRole("link").textContent).toContain("tracker.invalid");
});
