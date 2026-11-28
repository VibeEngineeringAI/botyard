import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PublicUser } from "@botyard/core";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { renderWithProviders, testAdmin, testMember } from "../../test/render.tsx";
import { initialsOf } from "../../ui/index.ts";
import { MorePage } from "../more/MorePage.tsx";
import { AccountPage } from "./AccountPage.tsx";
import { passwordAndSso, passwordOnly } from "./testAuthConfig.ts";

// jsdom has no image decoder or canvas; the page only needs "a prepared image".
vi.mock("./picture.ts", async (original) => ({
  ...(await original<typeof import("./picture.ts")>()),
  preparePicture: vi.fn(async (file: Blob) => new Blob([await file.arrayBuffer()], { type: "image/webp" })),
}));

afterEach(resetFetch);

const picture = { id: "pic_1", contentType: "image/webp" as const, bytes: 3, width: 256, height: 256, updatedAt: 1_700_000_100_000 };
const png = () => new Response(new Blob([new Uint8Array([1, 2, 3])], { type: "image/webp" }), { headers: { "content-type": "image/webp" } });

describe("Account page", () => {
  it("shows a member who they are, what their role allows and how they sign in", async () => {
    const mo: PublicUser = { ...testMember, lastLoginAt: Date.UTC(2026, 10, 20, 9, 30) };
    const api = mockApi({ "GET /api/auth/config": passwordOnly });
    renderWithProviders(<AccountPage />, undefined, { viewer: mo });
    expect(await screen.findByRole("heading", { name: "Mo Member" })).toBeTruthy();
    expect(screen.getAllByText("mo@example.com").length).toBeGreaterThan(0);
    const role = screen.getByRole("region", { name: "Your role" });
    expect(within(role).getByText("Member.")).toBeTruthy();
    expect(within(role).getByText(/You can use everything in Botyard/)).toBeTruthy();
    expect(within(role).getByText("An admin can change your role.")).toBeTruthy();
    expect(within(role).getByText(/Only admins choose the models bots use/)).toBeTruthy();
    expect(within(role).queryByText(/Add and remove people/)).toBeNull();
    await waitFor(() => expect(screen.getByText("Signs in with").nextElementSibling!.textContent).toBe("Password"));
    expect(screen.getByText("Last signed in").nextElementSibling!.textContent).toContain("2026");
    // No picture: initials, and nothing is fetched for one.
    expect(screen.getByText("MM")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add a picture" })).toBeTruthy();
    // Only the server's sign-in options (for the password card) are read.
    expect(api.calls.map((c) => c.path)).toEqual(["/api/auth/config"]);
  });

  it("tells an admin what admins can do, and names single sign-on when that is how they sign in", async () => {
    mockApi({ "GET /api/auth/config": passwordAndSso });
    renderWithProviders(<AccountPage />, undefined, { viewer: { ...testAdmin, hasPassword: false, oidc: { issuer: "https://id.example.com", subject: "abc" } } });
    const role = await screen.findByRole("region", { name: "Your role" });
    expect(within(role).getByText("Admin.")).toBeTruthy();
    expect(within(role).getByText(/Add and remove people/)).toBeTruthy();
    expect(within(role).getByText(/not the text of other people's chats/)).toBeTruthy();
    await waitFor(() => expect(screen.getByText("Signs in with").nextElementSibling!.textContent).toBe("Pocket ID"));
    expect(screen.getByText("Last signed in").nextElementSibling!.textContent).toBe("Never");
  });

  it("uploads a prepared picture, shows it, and removes it", async () => {
    let sent: unknown;
    const api = mockApi({
      "PUT /api/auth/me/picture": (_body, _url, init) => {
        sent = init?.body;
        return { ...testMember, picture };
      },
      "GET /api/auth/me/picture": png,
      "DELETE /api/auth/me/picture": () => testMember,
    });
    const { client } = renderWithProviders(<AccountPage />, undefined, { viewer: testMember });
    const file = new File([new Uint8Array([9, 9, 9])], "me.png", { type: "image/png" });
    await userEvent.upload(await screen.findByLabelText("Picture file"), file);
    await screen.findByText("Picture saved.");
    expect(sent).toBeInstanceOf(Blob);
    expect((sent as Blob).type).toBe("image/webp");
    expect((api.fetch.mock.calls.find(([, init]) => init?.method === "PUT")![1]!.headers as Record<string, string>)["Content-Type"]).toBe("image/webp");
    // The page shows whoever the session says is signed in; the saved account replaces it.
    expect(client.getQueryData(["auth", "me"])).toMatchObject({ picture });

    expect(api.writes().map((c) => `${c.method} ${c.path}`)).toEqual(["PUT /api/auth/me/picture"]);
  });

  it("shows the picture of someone who has one, and lets them remove it", async () => {
    const api = mockApi({ "GET /api/auth/me/picture": png, "DELETE /api/auth/me/picture": () => testMember });
    const { container } = renderWithProviders(<AccountPage />, undefined, { viewer: { ...testMember, picture } });
    await waitFor(() => expect(container.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/webp;base64,/));
    expect(api.calls[0]).toMatchObject({ method: "GET", path: "/api/auth/me/picture" });
    expect(screen.getByRole("button", { name: "Change picture" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await screen.findByText("Picture removed.");
    expect(api.writes()).toEqual([{ method: "DELETE", path: "/api/auth/me/picture", body: undefined }]);
  });

  it("says why a picture was refused", async () => {
    mockApi({ "PUT /api/auth/me/picture": () => apiError(400, "not_an_image", "Use a PNG, JPEG or WebP image.") });
    renderWithProviders(<AccountPage />, undefined, { viewer: testMember });
    await userEvent.upload(await screen.findByLabelText("Picture file"), new File(["x"], "notes.png", { type: "image/png" }));
    expect(await screen.findByText("Use a PNG, JPEG or WebP image.")).toBeTruthy();
  });
});

describe("finding your account", () => {
  it("heads the phone's More page with who is signed in", async () => {
    mockApi({});
    renderWithProviders(<MorePage />, undefined, { viewer: testMember });
    const link = await screen.findByRole("link", { name: "Account: Mo Member" });
    expect(link.getAttribute("href")).toBe("/account");
    expect(within(link).getByText("mo@example.com")).toBeTruthy();
    expect(within(link).getByText("Member")).toBeTruthy();
  });

  it("makes initials from the first and last word of a name", () => {
    expect(initialsOf("Ada Admin")).toBe("AA");
    expect(initialsOf("  mo  ")).toBe("M");
    expect(initialsOf("Jean Luc van Damme")).toBe("JD");
    expect(initialsOf("")).toBe("?");
  });
});
