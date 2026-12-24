import { Link } from "@tanstack/react-router";
import { useId } from "react";
import type { ComplexityTier, ModelPolicy, PublicProvider } from "@botyard/core";
import { COMPLEXITY_ORDER } from "@botyard/core/rules";
import { cn } from "../../lib/cn.ts";
import { Button, Field, Select } from "../../ui/index.ts";
import { defaultModel, defaultProvider, type ModelMode } from "./botForm.ts";
import { FormCard, type SectionProps } from "./parts.tsx";
import { RoutingFields } from "./RoutingSection.tsx";

const TIER_LABEL: Record<ComplexityTier, string> = { simple: "Simple", standard: "Standard", complex: "Complex" };

/**
 * Admin only. How this bot's models are chosen: through a model policy (its
 * own or the workspace default), or a pinned model with fallbacks; plus an
 * optional fixed complexity tier.
 */
export function ModelSection({
  draft,
  update,
  errors,
  providers,
  policies,
  storedMode,
}: SectionProps & { providers: PublicProvider[]; policies: ModelPolicy[] | undefined; /** The mode the saved bot is in; undefined for a new bot. */ storedMode?: ModelMode }) {
  const name = useId();
  const defaultPolicy = policies?.find((p) => p.isDefault);
  const chosen = policies?.find((p) => p.id === draft.modelPolicyId);
  const missing = draft.modelPolicyId && policies && !chosen;
  const linked = chosen ?? (draft.modelPolicyId ? undefined : defaultPolicy);

  const setMode = (modelMode: ModelMode) =>
    update((d) => {
      // Choosing to pin means the pin goes first, ahead of the policy.
      if (modelMode === "pinned") {
        // Entering pinned mode for a bot that never had a pinned model: start from the usual provider.
        if (!d.primary.provider) {
          const p = defaultProvider(providers);
          return { ...d, modelMode, overridePolicy: true, primary: { provider: p?.id ?? "", model: defaultModel(p) } };
        }
        return { ...d, modelMode, overridePolicy: true };
      }
      return { ...d, modelMode };
    });

  return (
    <FormCard
      title="Model routing"
      aside={
        <Link to="/models" className="text-[13px]">
          Models
        </Link>
      }
    >
      <div role="radiogroup" aria-label="How this bot's models are chosen" className="grid grid-cols-1 gap-2 @md:grid-cols-2">
        {(
          [
            ["policy", "Use a model policy", "The policy picks a model for each turn from how complex it looks."],
            // Pins carry overridePolicy, so the server tries them before the policy's models (see routeCandidates).
            ["pinned", "Pin a specific model", "Always tries this model and its fallbacks first, before the workspace policy."],
          ] as const
        ).map(([mode, label, hint]) => (
          <label
            key={mode}
            className={cn("flex cursor-pointer items-start gap-2.5 rounded-control border px-3 py-2.5 touch-target", draft.modelMode === mode ? "border-accent" : "border-line")}
          >
            <input type="radio" name={name} className="mt-0.5 accent-(--accent)" checked={draft.modelMode === mode} onChange={() => setMode(mode)} />
            <span className="flex flex-col">
              <span className="text-[14px] font-medium">{label}</span>
              <span className="text-[12px] text-subtle">{hint}</span>
            </span>
          </label>
        ))}
      </div>

      {draft.modelMode === "policy" ? (
        <div className="flex flex-col gap-2">
          <Field label="Policy" error={errors.modelPolicyId} hint={policies === undefined ? "Couldn't load the policies. The bot keeps its current one." : undefined}>
            {({ id, describedBy, invalid }) => (
              <Select id={id} aria-describedby={describedBy} aria-invalid={invalid || undefined} value={draft.modelPolicyId} onChange={(e) => update((d) => ({ ...d, modelPolicyId: e.target.value }))}>
                <option value="">Workspace default{defaultPolicy ? ` (${defaultPolicy.name})` : ""}</option>
                {missing && <option value={draft.modelPolicyId}>Missing policy ({draft.modelPolicyId})</option>}
                {(policies ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          {linked && (
            <Link to="/models/policies/$policyId" params={{ policyId: linked.id }} className="self-start text-[13px]">
              Open {linked.name}
            </Link>
          )}
          {storedMode === "pinned" && (
            <p className="m-0 text-[12px] text-subtle">
              Saving removes the pinned model (<span className="font-mono">{draft.primary.model}</span>) and its fallbacks.
            </p>
          )}
        </div>
      ) : (
        <>
          {!draft.overridePolicy && (
            <div role="note" className="flex flex-col items-start gap-2 rounded-control bg-sunken px-3 py-2.5 text-[13px]">
              <span>
                This bot was pinned before pins came first: the workspace default policy's models are still tried before{" "}
                <span className="font-mono">{draft.primary.model || "the pinned model"}</span>, which is only used when the policy offers none or they fail.
              </span>
              <Button size="sm" onClick={() => update((d) => ({ ...d, overridePolicy: true }))}>
                Try the pinned model first
              </Button>
            </div>
          )}
          <RoutingFields draft={draft} update={update} errors={errors} providers={providers} />
        </>
      )}

      <Field label="Complexity tier" hint="Fix every turn of this bot at one tier instead of scoring each turn." className="max-w-[320px]">
        {({ id, describedBy }) => (
          <Select id={id} aria-describedby={describedBy} value={draft.pinnedTier} onChange={(e) => update((d) => ({ ...d, pinnedTier: e.target.value as "" | ComplexityTier }))}>
            <option value="">Decided per turn</option>
            {COMPLEXITY_ORDER.map((t) => (
              <option key={t} value={t}>
                Always {TIER_LABEL[t]}
              </option>
            ))}
          </Select>
        )}
      </Field>
    </FormCard>
  );
}
