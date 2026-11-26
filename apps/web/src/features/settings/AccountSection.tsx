import { Link } from "@tanstack/react-router";
import { accountSection } from "../../app/nav.ts";
import { useViewer } from "../../lib/viewer.tsx";
import { Card, Icon, Pill } from "../../ui/index.ts";
import { PersonAvatar } from "../account/PersonAvatar.tsx";
import { SettingsSection } from "./SettingsSection.tsx";

/** Who is signed in, with the way to their account page (picture, name, password, sign out). */
export function AccountSection() {
  const { user } = useViewer();
  return (
    <SettingsSection id="account" title="Account" description="Your picture, name, password and sign-out are on your account page.">
      <Card className="p-0">
        <Link to={accountSection.to} className="flex items-center gap-3 rounded-panel p-4 text-ink hover:bg-sunken hover:no-underline">
          <PersonAvatar user={user} own size="lg" />
          <span className="flex min-w-0 flex-1 flex-col">
            <strong className="truncate font-semibold">{user.name}</strong>
            <span className="truncate text-[13px] text-subtle">{user.email}</span>
          </span>
          <Pill tone={user.role === "admin" ? "accent" : "neutral"}>{user.role === "admin" ? "Admin" : "Member"}</Pill>
          <span className="hidden text-[13px] font-medium text-accent sm:inline">Open your account</span>
          <Icon.ChevronRight size={16} className="text-subtle" />
        </Link>
      </Card>
    </SettingsSection>
  );
}
