import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Component, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { lazyPage } from "../../app/routeLoading.ts";
import { renderWithProviders as render } from "../../test/render.tsx";
import { LazyPart } from "./LazyPart.tsx";

const chunkError = () => new Error("Failed to fetch dynamically imported module: /assets/Part-abc.js");
const Part = ({ text }: { text: string }) => <p>{text}</p>;

class Outer extends Component<{ children: ReactNode }, { error?: Error }> {
  override state: { error?: Error } = {};
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  override render() {
    return this.state.error ? <p>Outer caught: {this.state.error.message}</p> : this.props.children;
  }
}

describe("LazyPart", () => {
  it("holds the place while the code loads, then shows the part", async () => {
    let arrive!: (mod: { Part: typeof Part }) => void;
    const Lazy = lazyPage(() => new Promise<{ Part: typeof Part }>((resolve) => (arrive = resolve)), "Part");
    render(
      <LazyPart what="The part" fallback={<span>Loading part</span>}>
        <Lazy text="Loaded" />
      </LazyPart>,
    );
    expect(await screen.findByText("Loading part")).toBeTruthy();
    arrive({ Part });
    expect(await screen.findByText("Loaded")).toBeTruthy();
  });

  it("says only this part failed to load, and loads it on Try again", async () => {
    const importer = vi.fn<() => Promise<{ Part: typeof Part }>>().mockRejectedValueOnce(chunkError()).mockResolvedValue({ Part });
    const Lazy = lazyPage(importer, "Part");
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <div>
        <p>Rest of the page</p>
        <LazyPart what="The part" fallback={null}>
          <Lazy text="Loaded" />
        </LazyPart>
      </div>,
    );
    expect((await screen.findByRole("alert")).textContent).toContain("The part couldn't be loaded.");
    expect(screen.getByText("Rest of the page")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loaded")).toBeTruthy();
    expect(importer).toHaveBeenCalledTimes(2);
    vi.mocked(console.error).mockRestore();
  });

  it("passes any other error to the boundary above", async () => {
    const Broken = (): ReactNode => {
      throw new Error("render bug");
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <Outer>
        <LazyPart what="The part" fallback={null}>
          <Broken />
        </LazyPart>
      </Outer>,
    );
    expect(await screen.findByText("Outer caught: render bug")).toBeTruthy();
    vi.mocked(console.error).mockRestore();
  });
});
