import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { AuthConfig } from "@botyard/core";
import { isLoopbackHost, originFixes, originRejected, unreachableFromOutside } from "../../lib/publicAddress.ts";
import { renderApp } from "../../test/app.tsx";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { PublicUrlWarning } from "../settings/PublicUrlWarning.tsx";

afterEach(() => resetFetch());

const here = window.location.origin;
const origins = (over: Partial<NonNullable<AuthConfig["origins"]>> = {}): AuthConfig["origins"] => ({
  publicUrl: "http://localhost:8787",
  pageAccepted: false,
  ...over,
});
const config = (over: Partial<AuthConfig> = {}): AuthConfig => ({
  setupRequired: false,
  local: { enabled: true },
  oidc: { enabled: false, name: "" },
  ...over,
});
const LAN = "http://192.168.1.20:8787";

describe("address helpers", () => {
  it("recognises loopback names", () => {
    for (const host of ["localhost", "LOCALHOST", "app.localhost", "127.0.0.1", "127.1.2.3", "[::1]", "::1"]) expect(isLoopbackHost(host)).toBe(true);
    for (const host of ["192.168.1.20", "botyard.tail1234.ts.net", "example.com", "localhost.example.com", "1270.0.0.1"]) expect(isLoopbackHost(host)).toBe(false);
  });

  it("treats the page as refused only when the server said so", () => {
    expect(originRejected(origins())).toBe(true);
    expect(originRejected(origins({ pageAccepted: true }))).toBe(false);
    expect(originRejected({ publicUrl: "http://localhost:8787" })).toBe(false);
    expect(originRejected(undefined)).toBe(false);
  });

  it("suggests changing a public URL left at localhost, and trusting the page otherwise", () => {
    expect(originFixes(LAN, origins()).map((f) => f.line)).toEqual([`BOTYARD_PUBLIC_URL=${LAN}`, `BOTYARD_TRUSTED_ORIGINS=${LAN}`]);
    // A public URL set on purpose stays, and the page is trusted instead.
    expect(originFixes(LAN, origins({ publicUrl: "https://botyard.example" }))[0].line).toBe(`BOTYARD_TRUSTED_ORIGINS=${LAN}`);
    // The Vite dev server on localhost is trusted, not made the public URL.
    expect(originFixes("http://localhost:5181", origins())[0].line).toBe("BOTYARD_TRUSTED_ORIGINS=http://localhost:5181");
    // An older server lists nothing: the public URL is the likely fix.
    expect(originFixes(LAN, undefined)[0].line).toBe(`BOTYARD_PUBLIC_URL=${LAN}`);
  });

  it("flags links on localhost only when the server is reached some other way", () => {
    expect(unreachableFromOutside("http://localhost:8787/hooks/hook_1", LAN)).toBe(true);
    expect(unreachableFromOutside("http://127.0.0.1:8787/hooks/hook_1", "https://botyard.tail1234.ts.net")).toBe(true);
    expect(unreachableFromOutside("http://localhost:8787/hooks/hook_1", "http://localhost:5181")).toBe(false);
    expect(unreachableFromOutside(`${LAN}/hooks/hook_1`, LAN)).toBe(false);
  });
});

describe("address notice on the auth screens", () => {
  it("warns on sign-in before anyone types, with the line to set", async () => {
    const api = mockApi({ "GET /api/auth/config": () => config({ origins: origins() }) });
    renderApp("/sign-in");
    const notice = await screen.findByRole("alert");
    // The server is asked about this page's own address.
    const asked = api.fetch.mock.calls.map(([input]) => new URL(String(input), "http://test")).find((u) => u.pathname === "/api/auth/config");
    expect(asked?.searchParams.get("origin")).toBe(here);
    expect(notice.textContent).toContain("This server doesn't accept sign-in from this address.");
    expect(notice.textContent).toContain(here);
    expect(notice.textContent).toContain("http://localhost:8787");
    expect(notice.textContent).toContain("restart Botyard");
    expect(notice.textContent).toContain("if BOTYARD_TRUSTED_ORIGINS is already set");
    // The test page is on localhost (like the Vite dev server), so trusting it comes first.
    const [primary, alternative] = originFixes(here, origins());
    expect(primary.line).toBe(`BOTYARD_TRUSTED_ORIGINS=${here}`);
    expect(screen.getByText(primary.line).tagName).toBe("CODE");
    expect(screen.getByRole("button", { name: `Copy the ${primary.name} line` })).toBeTruthy();
    expect(screen.getByText(alternative.line)).toBeTruthy();
    expect(screen.getByLabelText("Email")).toBeTruthy();
  });

  it("stays quiet when this address is accepted", async () => {
    mockApi({ "GET /api/auth/config": () => config({ origins: origins({ pageAccepted: true }) }) });
    renderApp("/sign-in");
    expect(await screen.findByLabelText("Email")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("warns on setup too, and keeps the setup form", async () => {
    mockApi({ "GET /api/auth/config": () => config({ setupRequired: true, origins: origins() }) });
    renderApp("/setup");
    expect((await screen.findByRole("alert")).textContent).toContain("This server doesn't accept sign-in from this address.");
    expect(screen.getByLabelText("Setup code")).toBeTruthy();
    expect(screen.getByText(originFixes(here, origins())[0].line).tagName).toBe("CODE");
  });

  it("explains a refused sign-in from a server that does not list its addresses", async () => {
    mockApi({
      "GET /api/auth/config": () => config(),
      "POST /api/auth/login": () => apiError(403, "forbidden_origin", "Requests from this website are not accepted."),
    });
    renderApp("/sign-in");
    expect(screen.queryByRole("alert")).toBeNull();
    await userEvent.type(await screen.findByLabelText("Email"), "mo@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "correct horse battery");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    const alerts = await screen.findAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.textContent).toContain("which the server doesn't expect");
    expect(screen.getByText(`BOTYARD_PUBLIC_URL=${here}`)).toBeTruthy();
  });

  it("explains a refused setup the same way", async () => {
    mockApi({
      "GET /api/auth/config": () => config({ setupRequired: true }),
      "POST /api/auth/setup": () => apiError(403, "forbidden_origin", "Requests from this website are not accepted."),
    });
    renderApp("/setup");
    await userEvent.type(await screen.findByLabelText("Setup code"), "ABCD-1234");
    await userEvent.type(screen.getByLabelText("Your name"), "Ada");
    await userEvent.type(screen.getByLabelText("Email"), "admin@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "long enough password");
    await userEvent.click(screen.getByRole("button", { name: "Create admin account" }));
    const alerts = await screen.findAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(screen.getByText(`BOTYARD_PUBLIC_URL=${here}`)).toBeTruthy();
  });
});

describe("public URL warning", () => {
  const hook = "http://localhost:8787/hooks/hook_1";

  it("gives admins the line to set when links point at localhost but the server is reached elsewhere", () => {
    render(<PublicUrlWarning url={hook} isAdmin server={LAN} />);
    const note = screen.getByRole("note");
    expect(note.textContent).toContain("Webhook URLs point at http://localhost:8787, so only the server's own machine can reach them.");
    expect(screen.getByText(`BOTYARD_PUBLIC_URL=${LAN}`)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy the BOTYARD_PUBLIC_URL line" })).toBeTruthy();
  });

  it("tells members who can fix it", () => {
    render(<PublicUrlWarning url={hook} isAdmin={false} server={LAN} />);
    expect(screen.getByRole("note").textContent).toContain("Ask an admin");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("is not shown when the server is reached on localhost too, or the links are not on localhost", () => {
    const { container, rerender } = render(<PublicUrlWarning url={hook} isAdmin server="http://localhost:5181" />);
    expect(container.textContent).toBe("");
    rerender(<PublicUrlWarning url={`${LAN}/hooks/hook_1`} isAdmin server={LAN} />);
    expect(container.textContent).toBe("");
  });
});
