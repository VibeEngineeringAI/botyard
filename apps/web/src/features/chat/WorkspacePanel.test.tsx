import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { WorkspacePanel } from "./WorkspacePanel.tsx";

it("keeps chat readable and the current tool mounted while resizing", () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  Object.defineProperty(container, "clientWidth", { value: 1100 });
  const panel = (tab: string) => <WorkspacePanel label="Atlas" tab={tab}><textarea aria-label="Draft" /></WorkspacePanel>;
  const view = render(panel("terminal"), { container });
  const divider = screen.getByRole("separator", { name: "Resize computer workspace" });
  const draft = screen.getByLabelText("Draft");
  const width = () => screen.getByRole("complementary").style.width;
  expect(width()).toBe("550px");
  fireEvent.keyDown(divider, { key: "ArrowLeft" });
  expect(width()).toBe("570px");
  fireEvent.keyDown(divider, { key: "End" });
  expect(width()).toBe("720px");
  fireEvent.keyDown(divider, { key: "Home" });
  expect(width()).toBe("340px");
  fireEvent.doubleClick(divider);
  expect(width()).toBe("550px");
  expect(screen.getByLabelText("Draft")).toBe(draft);
  view.rerender(panel("details"));
  expect(screen.queryByRole("separator")).toBeNull();
  expect(width()).toBe("340px");
});
