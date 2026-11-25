/** Route-level wrappers: read params and search from the router and hand them to the pages as props. */
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { BrowsePage } from "./BrowsePage.tsx";
import { ItemPage } from "./ItemPage.tsx";
import { parseBrowseSearch, type BrowseSearch } from "./logic.ts";

export { parseBrowseSearch };

/** `validateSearch` for /marketplace/$itemId: `?install=true` opens the install sheet on arrival. */
export function parseItemSearch(raw: Record<string, unknown>): { install?: boolean } {
  return raw.install === true || raw.install === "true" ? { install: true } : {};
}

export function MarketplaceBrowseRoute() {
  const search = parseBrowseSearch(useSearch({ strict: false }) as Record<string, unknown>);
  const navigate = useNavigate();
  const onSearch = (next: BrowseSearch) => void navigate({ to: "/marketplace", search: parseBrowseSearch({ ...next }), replace: true });
  return <BrowsePage search={search} onSearch={onSearch} />;
}

export function MarketplaceItemRoute() {
  const { itemId } = useParams({ strict: false }) as { itemId: string };
  const { install } = parseItemSearch(useSearch({ strict: false }) as Record<string, unknown>);
  // Keyed so moving between items (bundle member links) resets the page state.
  return <ItemPage key={itemId} itemId={itemId} openInstall={install} />;
}
