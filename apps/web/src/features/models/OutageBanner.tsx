import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { outageSentence } from "@botyard/core/rules";
import { api } from "../../lib/api.ts";
import { LocalTime } from "../../lib/LocalTime.tsx";
import { qk } from "../../lib/queryKeys.ts";
import { Icon } from "../../ui/index.ts";

/**
 * Admins only, on every page: bots are leaving messages unanswered because their providers fail. It cannot
 * be dismissed; it goes when a listed provider answers again or an admin changes it.
 */
export function OutageBanner() {
  const outage = useQuery({ queryKey: qk.models.outage, queryFn: api.models.outage });
  const providers = outage.data?.providers ?? [];
  if (!providers.length) return null;
  return (
    <div role="status" className="flex shrink-0 items-start gap-2.5 border-b border-line bg-surface px-4 py-2 text-[13px] text-ink">
      <Icon.Alert size={16} className="mt-0.5 shrink-0 text-danger" />
      <p className="min-w-0 flex-1">
        <strong className="font-semibold">Messages are going unanswered.</strong> {outageSentence(providers)}{" "}
        <span className="text-subtle">
          Since <LocalTime at={Math.min(...providers.map((provider) => provider.since))} show="dateTime" />.
        </span>
      </p>
      <Link to="/models/providers" className="shrink-0 font-medium">
        Check providers
      </Link>
    </div>
  );
}
