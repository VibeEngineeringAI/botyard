import type { PublicUser } from "@botyard/core";

/** Signed-in people for tests. `renderWithProviders` uses `testAdmin` unless told otherwise. */
export const testAdmin: PublicUser = {
  id: "u_admin",
  email: "admin@example.com",
  name: "Ada Admin",
  role: "admin",
  disabled: false,
  hasPassword: true,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

export const testMember: PublicUser = {
  id: "u_member",
  email: "mo@example.com",
  name: "Mo Member",
  role: "member",
  disabled: false,
  hasPassword: true,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};
