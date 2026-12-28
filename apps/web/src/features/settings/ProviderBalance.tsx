/** What is left to spend at a provider, on its card. OpenRouter reports it; for the others it is the admin's monthly budget less recorded spend. */
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import type { ProviderBalance, PublicProvider } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import type { Tone } from "../../ui/index.ts";
import { count, money } from "../usage/logic.ts";

/** Under this share of a limit is low. */
const LOW_SHARE = 0.1;
/** Account credit has no limit to compare with, so low is an amount. */
const LOW_CREDIT_USD = 5;

/** Null when there is nothing to ask for: no key, or no budget set. */
export function useProviderBalance(p: PublicProvider): UseQueryResult<ProviderBalance> | null {
  const enabled = p.kind === "openrouter" ? p.hasApiKey : p.monthlyBudgetUsd !== undefined;
  const query = useQuery({ queryKey: qk.providers.balance(p.id), queryFn: () => api.providers.balance(p.id), enabled });
  return enabled ? query : null;
}

const left = (usd: number) => money(Math.max(0, usd));

export function balanceWarning({ limit, creditUsd, budget }: ProviderBalance): { tone: Tone; text: string } | undefined {
  if ((limit && limit.remainingUsd <= 0) || (creditUsd != null && creditUsd <= 0)) return { tone: "danger", text: "Nothing left" };
  // An estimate, and it stops nothing, so it never says the provider is out.
  if (budget && budget.spentUsd >= budget.limitUsd) return { tone: "danger", text: "Over budget" };
  const low =
    (limit && limit.remainingUsd < limit.limitUsd * LOW_SHARE) ||
    (creditUsd != null && creditUsd < LOW_CREDIT_USD) ||
    (budget && budget.limitUsd - budget.spentUsd < budget.limitUsd * LOW_SHARE);
  return low ? { tone: "busy", text: "Running low" } : undefined;
}

function rowsOf({ limit, creditUsd, budget, problem }: ProviderBalance): { label: string; text: string; note?: string }[] {
  const rows: { label: string; text: string; note?: string }[] = [];
  if (limit === null) rows.push({ label: "Spending limit", text: "None on this key" });
  else if (limit) rows.push({ label: "Spending limit", text: `${left(limit.remainingUsd)} left of ${money(limit.limitUsd)}${limit.resets ? `, resets ${limit.resets}` : ""}` });
  if (creditUsd === null) rows.push({ label: "Account credit", text: "Not shown to this key", note: "OpenRouter only tells a management key or an account owner's key." });
  else if (creditUsd !== undefined) rows.push({ label: "Account credit", text: `${left(creditUsd)} left` });
  if (budget) {
    const over = budget.spentUsd - budget.limitUsd;
    const unpriced = budget.unpricedRequests;
    rows.push({
      label: "Monthly budget",
      text: over > 0 ? `≈ ${money(over)} over ${money(budget.limitUsd)}` : `≈ ${left(-over)} left of ${money(budget.limitUsd)}`,
      note: `Counts only what Botyard's bots spent this month${unpriced ? `, without ${count(unpriced)} ${unpriced === 1 ? "call" : "calls"} that had no price` : ""}.`,
    });
  }
  if (problem) rows.push({ label: "Balance", text: problem });
  return rows;
}

/** Rows for the card's description list. */
export function ProviderBalanceRows({ query }: { query: UseQueryResult<ProviderBalance> }) {
  const rows = query.data ? rowsOf(query.data) : [{ label: "Balance", text: query.error ? `Couldn't check it. ${errorMessage(query.error)}` : "Checking…" }];
  return rows.map(({ label, text, note }) => (
    <div key={label} className="contents">
      <dt className="text-subtle">{label}</dt>
      <dd className="m-0 min-w-0">
        {text}
        {note && <span className="block text-[12px] text-subtle">{note}</span>}
      </dd>
    </div>
  ));
}
