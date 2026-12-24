/** What each common identity provider needs, so nobody has to look up issuer formats. */
export interface IdentityPreset {
  id: "entra" | "okta" | "google" | "keycloak" | "other";
  label: string;
  /** Sign-in button label. */
  name: string;
  /** What to ask for. */
  question: string;
  issuer(answer: string): string;
  /** Where to register Botyard, and what to watch out for. */
  register: string;
  trustEmail?: boolean;
  /** Anyone could sign in there, so admit only people an admin adds unless told otherwise. */
  openToAnyone?: boolean;
}

const host = (answer: string) => answer.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
const asUrl = (answer: string) => `https://${host(answer)}`;

export const IDENTITY_PRESETS: readonly IdentityPreset[] = [
  {
    id: "entra",
    label: "Microsoft Entra ID",
    name: "Microsoft",
    question: "Directory (tenant) ID",
    issuer: (answer) => {
      const tenant = answer.trim();
      // "common" and "organizations" admit any Microsoft account, and their issuer never matches a token's.
      if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(tenant)) throw new Error("Use the tenant ID, such as 1b2c3d4e-0000-0000-0000-000000000000, from the app's Overview page.");
      return `https://login.microsoftonline.com/${tenant.toLowerCase()}/v2.0`;
    },
    register: "In Entra, open App registrations, choose New registration and pick a single tenant. Under Token configuration, add the optional ID token claim `email`.",
    // Entra never sends email_verified. With a single-tenant issuer only that directory's admins set addresses.
    trustEmail: true,
  },
  {
    id: "okta",
    label: "Okta",
    name: "Okta",
    question: "Okta domain, such as example.okta.com",
    issuer: asUrl,
    register: "In Okta, create an app integration of type OIDC, Web Application, and assign the people who may use it.",
  },
  {
    id: "google",
    label: "Google Workspace",
    name: "Google",
    question: "",
    issuer: () => "https://accounts.google.com",
    register: "In Google Cloud, set the OAuth consent screen's user type to Internal, then create an OAuth client of type Web application. With External, anyone with a Google account can sign in.",
    openToAnyone: true,
  },
  {
    id: "keycloak",
    label: "Keycloak",
    name: "Keycloak",
    question: "Realm address, such as id.example.com/realms/staff",
    issuer: asUrl,
    register: "In Keycloak, create an OpenID Connect client with client authentication on.",
  },
  {
    id: "other",
    label: "Another OpenID Connect provider",
    name: "Single sign-on",
    question: "Issuer URL",
    issuer: asUrl,
    register: "At your provider, create an OpenID Connect web client.",
  },
];
