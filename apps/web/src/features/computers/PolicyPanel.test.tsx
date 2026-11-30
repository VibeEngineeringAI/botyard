import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { CoordinatorPolicy } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { PolicyPanel, validatePolicy } from "./PolicyPanel.tsx";
import { apiError, fakeApi } from "./testApi.ts";

const policy: CoordinatorPolicy = { maxConcurrent: 4, idleTimeoutSeconds: 600, evictLruWhenFull: true, snapshotOnShutdown: true, maxLifetimeSeconds: 0, leaseTtlSeconds: 120, autoUpdateIdle: true, autoUpdateMaxDiskMiB: 2048 };

afterEach(() => setFetch((...a) => globalThis.fetch(...a)));

describe("validatePolicy", () => {
  it("mirrors the server's limits", () => {
    expect(validatePolicy(policy)).toEqual({});
    const e = validatePolicy({ ...policy, maxConcurrent: 0, idleTimeoutSeconds: 5, maxLifetimeSeconds: -1, leaseTtlSeconds: NaN, autoUpdateMaxDiskMiB: 70_000 });
    expect(Object.keys(e).sort()).toEqual(["autoUpdateMaxDiskMiB", "idleTimeoutSeconds", "leaseTtlSeconds", "maxConcurrent", "maxLifetimeSeconds"]);
  });
});

describe("PolicyPanel", () => {
  it("shows durations in friendly units and saves only on Save, with the full policy", async () => {
    const api = fakeApi({
      "GET /api/coordinator/policy": policy,
      "PUT /api/coordinator/policy": (r: { body: unknown }) => r.body,
    });
    const user = userEvent.setup();
    renderWithProviders(<PolicyPanel />);
    const idle = await screen.findByLabelText("Idle timeout");
    expect((idle as HTMLInputElement).value).toBe("10");
    const save = screen.getByRole("button", { name: "Save policy" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    await user.clear(idle);
    await user.type(idle, "15");
    await user.click(screen.getByRole("switch", { name: "Evict least-recently-used when full" }));
    expect(api.calls.some((c) => c.method === "PUT")).toBe(false);
    await user.click(save);
    expect(await screen.findByText("Policy saved.")).toBeTruthy();
    expect(api.calls.find((c) => c.method === "PUT")!.body).toEqual({ ...policy, idleTimeoutSeconds: 900, evictLruWhenFull: false });
  });

  it("saves the automatic image update settings, and greys out the disk limit while updates are off", async () => {
    const api = fakeApi({
      "GET /api/coordinator/policy": policy,
      "PUT /api/coordinator/policy": (r: { body: unknown }) => r.body,
    });
    const user = userEvent.setup();
    renderWithProviders(<PolicyPanel />);
    const limit = (await screen.findByLabelText("Largest disk to update automatically")) as HTMLInputElement;
    await user.clear(limit);
    await user.type(limit, "512");
    await user.click(screen.getByRole("switch", { name: "Update idle computers to a new image" }));
    expect(limit.disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: "Save policy" }));
    expect(await screen.findByText("Policy saved.")).toBeTruthy();
    expect(api.calls.find((c) => c.method === "PUT")!.body).toEqual({ ...policy, autoUpdateIdle: false, autoUpdateMaxDiskMiB: 512 });
  });

  it("shows validation errors and does not send an invalid policy", async () => {
    const api = fakeApi({ "GET /api/coordinator/policy": policy });
    const user = userEvent.setup();
    renderWithProviders(<PolicyPanel />);
    const max = await screen.findByLabelText("Max concurrent computers");
    await user.clear(max);
    await user.type(max, "99");
    await user.click(screen.getByRole("button", { name: "Save policy" }));
    expect(screen.getByText("Enter a whole number from 1 to 64.")).toBeTruthy();
    expect(max.getAttribute("aria-invalid")).toBe("true");
    expect(api.calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("shows the server's message when it rejects the policy", async () => {
    fakeApi({
      "GET /api/coordinator/policy": policy,
      "PUT /api/coordinator/policy": apiError(400, "invalid_request", "Lease length must be at least 5 seconds."),
    });
    const user = userEvent.setup();
    renderWithProviders(<PolicyPanel />);
    await user.click(await screen.findByRole("switch", { name: "Snapshot disk on shutdown" }));
    await user.click(screen.getByRole("button", { name: "Save policy" }));
    expect(await screen.findByText("Lease length must be at least 5 seconds.")).toBeTruthy();
  });
});
