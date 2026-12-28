/**
 * A member adding people by email to a new group: every token is checked
 * before anything is sent, and nothing the member typed or picked is lost.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationInput, type Bot } from "@botyard/core";
import { forMemberBot } from "@botyard/core/rules";
import { fixtureBots, fixtureConversations } from "../../dev/fixtures.ts";
import { qk } from "../../lib/queryKeys.ts";
import { ViewerProvider } from "../../lib/viewer.tsx";
import { apiError, mockApi, resetFetch } from "../../test/mockApi.ts";
import { testMember } from "../../test/viewers.ts";
import { ToastProvider } from "../../ui/index.ts";
import { NewGroupDialog } from "./NewGroupDialog.tsx";
import { checkRecipients, MAX_PEOPLE_BY_EMAIL, recipientProblem } from "./people.ts";

afterEach(() => resetFetch());

describe("checkRecipients", () => {
  it("keeps valid addresses once, lowercased, in typed order", () => {
    expect(checkRecipients("Sam@Example.com, kit@example.com; sam@example.com\nKIT@example.com")).toEqual({
      emails: ["sam@example.com", "kit@example.com"],
      invalid: [],
      duplicates: ["sam@example.com", "kit@example.com"],
      tooMany: false,
    });
  });

  it("names every token that is not an address, as typed", () => {
    const check = checkRecipients("sam.example.com, kit@example.com, Jo@, sam.example.com, a@b");
    expect(check.emails).toEqual(["kit@example.com"]);
    expect(check.invalid).toEqual(["sam.example.com", "Jo@", "a@b"]);
    expect(recipientProblem(check)).toBe("These are not email addresses: “sam.example.com”, “Jo@”, “a@b”. Fix or remove them.");
    expect(recipientProblem(checkRecipients("sam.example.com"))).toBe("“sam.example.com” is not an email address. Fix or remove it.");
  });

  it("agrees with the server's rule for each address", () => {
    const rule = ConversationInput.shape.memberEmails;
    for (const token of ["a@b", "x@y.c", "sam@example.com", "first.last+tag@sub.example.org", "sam@@example.com"]) {
      const check = checkRecipients(token);
      expect(check.emails.length === 1, token).toBe(rule.safeParse([token.toLowerCase()]).success);
    }
  });

  it("reads pasted lists, including named addresses", () => {
    expect(checkRecipients('"Sam Reyes" <sam@example.com>,\n\tKit Lee <Kit@Example.com>\r\n').emails).toEqual(["sam@example.com", "kit@example.com"]);
    expect(checkRecipients("").emails).toEqual([]);
    expect(recipientProblem(checkRecipients("  , ;\n"))).toBeUndefined();
  });

  it("never drops text around angle brackets without naming it", () => {
    expect(checkRecipients("<>").invalid).toEqual(["<>"]);
    expect(checkRecipients("Sam <>, kit@example.com")).toMatchObject({ emails: ["kit@example.com"], invalid: ["<>"] });
    expect(checkRecipients("Sam <   >").invalid).toEqual(["<   >"]);
    // Words before a bracketed address that read as addresses are not a display name.
    expect(checkRecipients("alice@example.com Bob <bob@example.com>")).toMatchObject({ emails: ["alice@example.com", "bob@example.com"], invalid: ["Bob"] });
    expect(checkRecipients("sam.example.com Bob <bob@example.com>").invalid).toEqual(["sam.example.com", "Bob"]);
    expect(checkRecipients("alice@example.com\tBob <bob@example.com>").invalid).toEqual(["Bob"]);
    // Unclosed brackets or quotes still have every token checked.
    expect(checkRecipients("a<b@x.com, kit@example.com")).toMatchObject({ emails: ["kit@example.com"], invalid: ["a<b@x.com"] });
    expect(checkRecipients('"Sam sam@example.com, kit@example.com')).toMatchObject({ emails: ["sam@example.com", "kit@example.com"], invalid: ['"Sam'] });
  });

  it("keeps a quoted display name with a comma in one entry", () => {
    expect(checkRecipients('"Reyes, Sam" <sam@example.com>; Kit Lee <kit@example.com>')).toMatchObject({ emails: ["sam@example.com", "kit@example.com"], invalid: [] });
    expect(checkRecipients("Sam R. Jones <sam@example.com>").emails).toEqual(["sam@example.com"]);
  });

  it("refuses more addresses than one request may carry", () => {
    const many = Array.from({ length: MAX_PEOPLE_BY_EMAIL + 1 }, (_, i) => `p${i}@example.com`);
    expect(ConversationInput.shape.memberEmails.safeParse(many.slice(0, MAX_PEOPLE_BY_EMAIL)).success).toBe(true);
    expect(ConversationInput.shape.memberEmails.safeParse(many).success).toBe(false);
    expect(recipientProblem(checkRecipients(many.join(",")))).toBe(`You can add up to ${MAX_PEOPLE_BY_EMAIL} people at once; this lists ${MAX_PEOPLE_BY_EMAIL + 1}.`);
  });
});

describe("new group dialog", () => {
  function serve(bots: readonly Bot[] = fixtureBots) {
    return mockApi({
      "GET /api/bots": () => ({ items: bots.map((b) => forMemberBot(b) as Bot) }),
      "GET /api/computers": () => ({ items: [] }),
      "GET /api/users": () => apiError(403, "forbidden", "Only an admin can do this."),
      "POST /api/conversations": (b) => ({ ...fixtureConversations[4]!, ...(b as object), id: "g_new", memberIds: ((b as { memberEmails?: string[] }).memberEmails ?? []).map((_, i) => `u_${i}`) }),
    });
  }

  function renderDialog() {
    const rootRoute = createRootRoute({ component: () => <NewGroupDialog open onClose={() => {}} /> });
    const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory({ initialEntries: ["/"] }) });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <ViewerProvider user={testMember}>
            <RouterProvider router={router as never} />
          </ViewerProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
    return client;
  }

  async function fill(people: string) {
    await userEvent.click(await screen.findByRole("checkbox", { name: /Atlas/ }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Juno/ }));
    await userEvent.type(screen.getByLabelText("Group name"), "Launch room");
    const field = screen.getByLabelText("Add people by email");
    if (people) await userEvent.type(field, people);
    return field as HTMLInputElement;
  }

  const createGroup = () => userEvent.click(screen.getByRole("button", { name: "Create group" }));

  it("keeps a short bot list free of search controls", async () => {
    serve(fixtureBots.slice(0, 2));
    renderDialog();
    await screen.findByRole("checkbox", { name: /Atlas/ });
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  it("keeps focus when clearing a search after the bot list shrinks", async () => {
    serve(Array.from({ length: 6 }, (_, i) => ({ ...fixtureBots[0]!, id: `bot_${i}`, name: `Helper ${i}` })));
    const client = renderDialog();
    const search = await screen.findByRole("searchbox");
    await userEvent.type(search, "Helper");
    await act(async () => { client.setQueryData(qk.bots.list, { items: fixtureBots.slice(0, 2) }); });
    await screen.findByText(/No matching bots/);
    await userEvent.keyboard("{Escape}");
    expect(document.activeElement).toBe(search);
    expect(screen.getByRole("checkbox", { name: /Atlas/ })).toBeTruthy();
  });

  it("keeps selections across name and role searches and reserves Enter for the form outside search", async () => {
    const api = serve(Array.from({ length: 8 }, (_, i) => ({
      ...fixtureBots[0]!, id: `b_${i}`, name: `Helper ${i}`, role: i === 7 ? "Plan trips" : "Research",
    })));
    renderDialog();
    const search = await screen.findByRole<HTMLInputElement>("searchbox", { name: "Search bots by name or role" });
    await userEvent.type(search, "helper 2");
    await userEvent.click(screen.getByRole("checkbox", { name: /Helper 2/ }));
    expect(screen.getByText("1 selected")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Clear bot search" }));
    expect(document.activeElement).toBe(search);
    await userEvent.keyboard("TRIPS");
    expect(screen.queryByRole("checkbox", { name: /Helper 2/ })).toBeNull();
    await userEvent.click(screen.getByRole("checkbox", { name: /Helper 7/ }));
    expect(screen.getByText("2 selected")).toBeTruthy();
    await userEvent.type(search, "x{Enter}");
    expect(screen.getByText(/No matching bots/)).toBeTruthy();
    expect(api.writes()).toHaveLength(0);
    await userEvent.keyboard("{Escape}");
    expect(search.value).toBe("");
    expect(screen.getAllByRole("checkbox", { checked: true })).toHaveLength(2);
    await userEvent.keyboard("trips");
    await createGroup();
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]!.body).toMatchObject({ botIds: ["b_2", "b_7"] });
  });

  it("does not create the group without a person typed as sam.example.com", async () => {
    const api = serve();
    renderDialog();
    const field = await fill("sam.example.com");
    await createGroup();
    expect(api.writes()).toHaveLength(0);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(field.getAttribute("aria-describedby")!)!.textContent).toBe("“sam.example.com” is not an email address. Fix or remove it.");
    expect(document.activeElement).toBe(field);
    // Everything the member entered is still there.
    expect(field.value).toBe("sam.example.com");
    expect((screen.getByLabelText("Group name") as HTMLInputElement).value).toBe("Launch room");
    expect((screen.getByRole("checkbox", { name: /Atlas/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("checkbox", { name: /Juno/ }) as HTMLInputElement).checked).toBe(true);

    await userEvent.clear(field);
    await userEvent.type(field, "sam@example.com");
    expect(field.getAttribute("aria-invalid")).toBeNull();
    await createGroup();
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]!.body).toEqual({ kind: "group", botIds: ["b_atlas", "b_juno"], title: "Launch room", maxBotTurns: 3, memberEmails: ["sam@example.com"] });
  });

  it("names only the bad tokens in a mixed list and sends nothing until they are fixed", async () => {
    const api = serve();
    renderDialog();
    const field = await fill("kit@example.com, sam.example.com; jo@");
    await createGroup();
    expect(api.writes()).toHaveLength(0);
    expect(screen.getByText("These are not email addresses: “sam.example.com”, “jo@”. Fix or remove them.")).toBeTruthy();
    expect(field.value).toBe("kit@example.com, sam.example.com; jo@");

    await userEvent.clear(field);
    await userEvent.type(field, "kit@example.com, sam@example.com");
    await createGroup();
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]!.body).toMatchObject({ memberEmails: ["kit@example.com", "sam@example.com"] });
  });

  it("shows a bad address when the member leaves the field, before submitting", async () => {
    serve();
    renderDialog();
    const field = await fill("sam.example.com");
    expect(field.getAttribute("aria-invalid")).toBeNull();
    await userEvent.tab();
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("“sam.example.com” is not an email address. Fix or remove it.")).toBeTruthy();
  });

  it("sends a repeated address once and says so", async () => {
    const api = serve();
    renderDialog();
    await fill("sam@example.com, Sam@Example.com");
    await userEvent.tab();
    expect(screen.getByText("sam@example.com is listed more than once and will be added once.")).toBeTruthy();
    await createGroup();
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]!.body).toMatchObject({ memberEmails: ["sam@example.com"] });
  });

  it("checks a pasted list the same way", async () => {
    const api = serve();
    renderDialog();
    const field = await fill("");
    await userEvent.click(field);
    await userEvent.paste("Sam Reyes <sam@example.com>\nkit.example.com\n");
    await createGroup();
    expect(api.writes()).toHaveLength(0);
    expect(screen.getByText("“kit.example.com” is not an email address. Fix or remove it.")).toBeTruthy();

    await userEvent.clear(field);
    await userEvent.paste("Sam Reyes <sam@example.com>\nkit@example.com\n");
    await createGroup();
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]!.body).toMatchObject({ memberEmails: ["sam@example.com", "kit@example.com"] });
  });

  it("keeps line breaks in a pasted list as separators", async () => {
    const api = serve();
    renderDialog();
    const field = await fill("jo@example.com ");
    await userEvent.click(field);
    await userEvent.paste("sam@example.com\r\nalice@example.com\tBob <bob@example.com>\n");
    expect(field.value).toBe("jo@example.com sam@example.com, alice@example.com Bob <bob@example.com>");
    await createGroup();
    expect(api.writes()).toHaveLength(0);
    expect(screen.getByText("“Bob” is not an email address. Fix or remove it.")).toBeTruthy();
  });

  it("clears the server's answer once the list changes", async () => {
    let attempt = 0;
    const api = mockApi({
      "GET /api/bots": () => ({ items: fixtureBots.map((b) => forMemberBot(b) as Bot) }),
      "GET /api/computers": () => ({ items: [] }),
      "POST /api/conversations": (b) => (attempt++ === 0 ? apiError(400, "unknown_email", "No account uses kit@example.com.") : { ...fixtureConversations[4]!, ...(b as object), id: "g_new" }),
    });
    renderDialog();
    const field = await fill("kit@example.com");
    await createGroup();
    expect((await screen.findByRole("alert")).textContent).toContain("No account uses kit@example.com.");
    await userEvent.clear(field);
    await userEvent.type(field, "sam.example.com");
    expect(screen.queryByRole("alert")).toBeNull();
    await createGroup();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("“sam.example.com” is not an email address. Fix or remove it.")).toBeTruthy();
    expect(api.writes()).toHaveLength(1);
  });

  it("checks the list when the member presses Enter in the field", async () => {
    const api = serve();
    renderDialog();
    const field = await fill("sam.example.com");
    await userEvent.type(field, "{Enter}");
    expect(api.writes()).toHaveLength(0);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(field);

    await userEvent.clear(field);
    await userEvent.type(field, "sam@example.com{Enter}");
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]!.body).toMatchObject({ memberEmails: ["sam@example.com"] });
  });

  it("creates the group with no one else when the field is left empty", async () => {
    const api = serve();
    renderDialog();
    await fill("");
    await createGroup();
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]!.body).not.toHaveProperty("memberEmails");
  });
});
