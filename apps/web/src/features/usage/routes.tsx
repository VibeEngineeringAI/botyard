/** Route component for /usage, for admins only (members are sent to Chats). The page's state is the address's search. */
import { useNavigate, useSearch } from "@tanstack/react-router";
import { RequireAdmin } from "../../lib/viewer.tsx";
import { parseUsageSearch, type UsageSearch } from "./logic.ts";
import { UsagePage } from "./UsagePage.tsx";

export { parseUsageSearch };

export function UsageRoute() {
  const search = parseUsageSearch(useSearch({ strict: false }) as Record<string, unknown>);
  const navigate = useNavigate();
  const onSearch = (next: UsageSearch) => void navigate({ to: "/usage", search: parseUsageSearch({ ...next }) });
  return (
    <RequireAdmin>
      <UsagePage search={search} onSearch={onSearch} />
    </RequireAdmin>
  );
}
