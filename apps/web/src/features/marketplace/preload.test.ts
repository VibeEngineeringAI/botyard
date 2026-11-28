import { expect, it, vi } from "vitest";
import { router } from "../../app/router.tsx";

const loadMarkdown = vi.hoisted(() => vi.fn());
vi.mock("streamdown", () => {
  loadMarkdown();
  return { Streamdown: () => null, defaultRehypePlugins: {} };
});

it("loads markdown only when the item route is preloaded", async () => {
  await router.preloadRoute({ to: "/marketplace" });
  expect(loadMarkdown).toHaveBeenCalledTimes(0);
  await router.preloadRoute({ to: "/marketplace/$itemId", params: { itemId: "kit" } });
  expect(loadMarkdown).toHaveBeenCalledTimes(1);
});
