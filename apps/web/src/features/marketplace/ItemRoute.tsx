import { useParams, useSearch } from "@tanstack/react-router";
import { ItemPage } from "./ItemPage.tsx";
import { parseItemSearch } from "./logic.ts";

export function MarketplaceItemRoute() {
  const { itemId } = useParams({ strict: false }) as { itemId: string };
  const { install } = parseItemSearch(useSearch({ strict: false }) as Record<string, unknown>);
  // Keyed so moving between items (bundle member links) resets the page state.
  return <ItemPage key={itemId} itemId={itemId} openInstall={install} />;
}
