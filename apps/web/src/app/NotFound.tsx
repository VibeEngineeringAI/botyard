import { Link } from "@tanstack/react-router";
import { EmptyState, Icon } from "../ui/index.ts";

export function NotFound() {
  return (
    <main className="flex flex-1 items-center justify-center">
      <EmptyState icon={<Icon.Info />} title="Page not found" action={<Link to="/chats">Go to chats</Link>}>
        This address doesn't match any page in Botyard.
      </EmptyState>
    </main>
  );
}
