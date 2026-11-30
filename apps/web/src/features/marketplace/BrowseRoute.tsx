import { useNavigate, useSearch } from "@tanstack/react-router";
import { BrowsePage } from "./BrowsePage.tsx";
import { parseBrowseSearch, type BrowseSearch } from "./logic.ts";

export function MarketplaceBrowseRoute() {
  const search = parseBrowseSearch(useSearch({ strict: false }) as Record<string, unknown>);
  const navigate = useNavigate();
  const onSearch = (next: BrowseSearch) => void navigate({ to: "/marketplace", search: parseBrowseSearch({ ...next }), replace: true });
  return <BrowsePage search={search} onSearch={onSearch} />;
}
