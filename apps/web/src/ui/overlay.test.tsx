import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { Button } from "./controls.tsx";
import { Dialog } from "./overlay.tsx";

it("submits a dialog form with Enter in a field, and not from other buttons", async () => {
  const onSubmit = vi.fn();
  const other = vi.fn();
  render(
    <Dialog open onClose={vi.fn()} title="Name it" onSubmit={onSubmit} footer={<Button type="submit">Create</Button>}>
      <label>
        Name <input />
      </label>
      <Button onClick={other}>Pick</Button>
    </Dialog>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Pick" }));
  expect(other).toHaveBeenCalledOnce();
  expect(onSubmit).not.toHaveBeenCalled();
  await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "Launch{Enter}");
  expect(onSubmit).toHaveBeenCalledOnce();
});
