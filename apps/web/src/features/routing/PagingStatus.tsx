import { errorMessage } from "../../lib/api.ts";
import { Button } from "../../ui/index.ts";
import type { useDecisionPages } from "./useDecisionPages.ts";

/** Shared by every list of routing decisions (the routing log, the usage drawer's calls). */
export type DecisionPages = ReturnType<typeof useDecisionPages>;
/** What the list calls its rows, e.g. `{ one: "call", many: "calls" }`. */
export interface Noun {
  one: string;
  many: string;
}

const pagesText = (n: number) => (n === 1 ? "1 page" : `${n.toLocaleString()} pages`);

/** For a list with no rows yet: how far the search went, and whether older ones remain unsearched. */
export function searchedText(pages: DecisionPages, noun: Noun): string {
  // A gap is newer rows the live page no longer reaches: no match there is known either.
  const gap = pages.gapAt !== undefined;
  const unsearched =
    gap && pages.hasNextPage ? `Some newer ${noun.many}, above, and older ones` : gap ? `Some newer ${noun.many}, above,` : pages.hasNextPage ? `Older ${noun.many}` : undefined;
  return `Searched ${pagesText(pages.scan.pages)} of the log without a match.${unsearched ? ` ${unsearched} have not been searched yet.` : ""}`;
}

/** Where the search of older rows stands, and the one way to take it further. */
export function ScanStatus({ pages, noun, hasItems, size }: { pages: DecisionPages; noun: Noun; hasItems: boolean; size?: "sm" }) {
  const { scan } = pages;
  if (!pages.hasNextPage) {
    return hasItems && scan.pages > 1 ? <p className="m-0 self-center text-[13px] text-subtle">{`That is the oldest ${noun.one} kept.`}</p> : null;
  }
  return (
    <div role="status" className="flex flex-col items-center gap-2 text-center">
      {hasItems && scan.emptySinceMatch > 0 && (
        <p className="m-0 text-[13px] text-subtle">{`Searched ${pagesText(scan.emptySinceMatch)} more without an older match. Older ${noun.many} have not been searched yet.`}</p>
      )}
      <Button size={size} loading={pages.isFetchingNextPage} disabled={pages.isBusy && !pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()}>
        {hasItems ? `Load older ${noun.many}` : `Search older ${noun.many}`}
      </Button>
    </div>
  );
}

/** Shown between the live newest page and older pages it no longer reaches. */
export function GapNotice({ pages, noun }: { pages: DecisionPages; noun: Noun }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-dashed border-line bg-sunken px-3 py-2 text-[13px]">
      <span>
        {pages.gapProgress > 0
          ? `Newer ${noun.many} arrived. Checked ${pagesText(pages.gapProgress)} of them so far; some between here and below are still not shown.`
          : `Newer ${noun.many} arrived. Some between here and below are not shown.`}
        {pages.gapError ? <span role="alert" className="block text-danger">{errorMessage(pages.gapError)}</span> : null}
      </span>
      <Button size="sm" loading={pages.isFillingGap} disabled={pages.isBusy && !pages.isFillingGap} onClick={() => void pages.fillGap()}>
        {`Load the missing ${noun.many}`}
      </Button>
    </div>
  );
}
