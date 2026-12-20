import { act, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { CoordinatorPolicy } from "@botyard/core";
import { setFetch } from "../../lib/api.ts";
import { renderWithProviders } from "../../test/render.tsx";
import { PolicyPanel, validatePolicy } from "./PolicyPanel.tsx";
import { apiError, fakeApi } from "./testApi.ts";

const policy: CoordinatorPolicy = { maxConcurrent: 4, idleTimeoutSeconds: 600, evictLruWhenFull: true, snapshotOnShutdown: true, maxLifetimeSeconds: 0, leaseTtlSeconds: 120 };

afterEach(() => setFetch((...a) => globalThis.fetch(...a)));

describe("validatePolicy", () => {
  it("mirrors the server's limits", () => {
    expect(validatePolicy(policy)).toEqual({});
    const e = validatePolicy({ ...policy, maxConcurrent: 0, idleTimeoutSeconds: 5, maxLifetimeSeconds: -1, leaseTtlSeconds: NaN });
    expect(Object.keys(e).sort()).toEqual(["idleTimeoutSeconds", "leaseTtlSeconds", "maxConcurrent", "maxLifetimeSeconds"]);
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

  it("clears the previous server error as soon as a new save starts", async () => {
    let attempt = 0;
    let finishSecond!: (r: Response) => void;
    setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://test").pathname;
      if ((init?.method ?? "GET") === "GET" && path === "/api/coordinator/policy") return Response.json(policy);
      if (init?.method === "PUT" && path === "/api/coordinator/policy") {
        attempt++;
        if (attempt === 1) return apiError(500, "internal", "Could not save policy right now.");
        return new Promise<Response>((resolve) => (finishSecond = resolve));
      }
      return apiError(404, "not_found", `No fake for ${init?.method ?? "GET"} ${path}`);
    }) as typeof fetch);
    const user = userEvent.setup();
    renderWithProviders(<PolicyPanel />);
    await user.click(await screen.findByRole("switch", { name: "Snapshot disk on shutdown" }));
    await user.click(screen.getByRole("button", { name: "Save policy" }));
    expect(await screen.findByText("Could not save policy right now.")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Save policy" }));
    expect(await screen.findByText("Saving policy…")).toBeTruthy();
    expect(screen.queryByText("Could not save policy right now.")).toBeNull();

    await act(async () => finishSecond(Response.json({ ...policy, snapshotOnShutdown: false })));
    expect(await screen.findByText("Policy saved.")).toBeTruthy();
  });
});
