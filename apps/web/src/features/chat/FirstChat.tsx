import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Button, Icon } from "../../ui/index.ts";

export function useConfiguredProvider(enabled: boolean) {
  const providers = useQuery({ queryKey: qk.providers.all, queryFn: api.providers.list, enabled });
  return enabled && providers.data ? providers.data.items.some((provider) => provider.kind !== "mock") : undefined;
}

export function FirstChat({ onCreate }: { onCreate: () => void }) {
  const provider = useConfiguredProvider(true);
  const policies = useQuery({ queryKey: qk.models.policies, queryFn: api.models.policies });
  const hasDefault = policies.data?.items.some((policy) => policy.isDefault);
  return (
    <section className="mx-auto w-full max-w-md px-4 py-6">
      <h2 className="mb-4 font-display text-2xl font-semibold">Start your first chat</h2>
      <ol className="m-0 list-none divide-y divide-line rounded-panel border border-line bg-surface p-0">
        <Step number={1} done={provider}>
          <Link to="/models/providers">{provider ? "Model provider connected" : "Add a model provider"}</Link>
          <p className="mt-1 text-sm text-subtle">Connect the models your bots can use.</p>
        </Step>
        <Step number={2} done={hasDefault}>
          <Link to="/models/policies">{hasDefault ? "Default policy selected" : "Choose a default policy"}</Link>
          <p className="mt-1 text-sm text-subtle">Optional. Set how bots choose a model.</p>
        </Step>
        <Step number={3}>
          <Button variant="primary" onClick={onCreate}>Create your first bot</Button>
        </Step>
      </ol>
    </section>
  );
}

function Step({ number, done, children }: { number: number; done?: boolean; children: React.ReactNode }) {
  return <li className="flex items-start gap-3 p-4">
    <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-sunken font-mono text-sm text-subtle">
      {done ? <Icon.Check size={14} /> : number}
    </span>
    <div className="self-center text-sm font-medium">{children}</div>
  </li>;
}
