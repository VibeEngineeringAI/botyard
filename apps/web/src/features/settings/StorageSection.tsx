import { useMutation } from "@tanstack/react-query";
import type { SettingsView, StorageDriverView, StorageTestResult } from "@botyard/core";
import { api, errorMessage } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { clockTime } from "../../lib/format.ts";
import { Button, Card, CodeBlock, Icon, Mono, Pill, StatusDot } from "../../ui/index.ts";
import { SettingsSection } from "./SettingsSection.tsx";

type Cloud = StorageDriverView["cloud"];
export const clouds: { cloud: Cloud; title: string; services: string; fit: string }[] = [
  { cloud: "local", title: "Local", services: "SQLite + local disk", fit: "One machine, zero setup" },
  { cloud: "aws", title: "AWS", services: "DynamoDB + S3", fit: "Serverless, several server processes" },
  { cloud: "gcp", title: "Google Cloud", services: "Firestore + Cloud Storage", fit: "Serverless, several server processes" },
  { cloud: "azure", title: "Azure", services: "Cosmos DB + Blob Storage", fit: "Serverless, several server processes" },
];

export type EnvVar = StorageDriverView["env"][number];

/** A cloud's drivers and the union of their environment variables (shared ones listed once). */
export function groupByCloud(drivers: StorageDriverView[]) {
  return clouds.map((c) => {
    const own = drivers.filter((d) => d.cloud === c.cloud);
    const env = new Map<string, EnvVar & { usedBy: string[] }>();
    for (const d of own) {
      for (const v of d.env) {
        const seen = env.get(v.name);
        if (seen) {
          seen.usedBy.push(d.driver);
          seen.required ||= v.required;
        } else env.set(v.name, { ...v, usedBy: [d.driver] });
      }
    }
    return { ...c, drivers: own, env: [...env.values()], active: own.some((d) => d.active) };
  });
}

export function StorageSection({ settings }: { settings: SettingsView }) {
  const drivers = settings.storage.drivers;
  const label = (kind: "documents" | "objects", driver: string) => drivers.find((d) => d.kind === kind && d.driver === driver)?.label ?? driver;
  const test = useMutation({ mutationFn: api.settings.testStorage });
  return (
    <SettingsSection
      id="storage"
      title="Storage backend"
      description="Where chats, bot settings and computer snapshots live. Documents (records) and objects (files and snapshots) can use different services."
    >
      <Card className="flex flex-col gap-4 p-4 shell:p-5">
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(240px,100%),1fr))] gap-3">
          <ActiveDriver kind="Documents" variable="BOTYARD_DOCUMENTS" driver={settings.storage.documents} label={label("documents", settings.storage.documents)} />
          <ActiveDriver kind="Objects" variable="BOTYARD_OBJECTS" driver={settings.storage.objects} label={label("objects", settings.storage.objects)} />
        </div>
        <p className="m-0 flex items-start gap-2 rounded-control bg-sunken px-3 py-2.5 text-[13px]">
          <Icon.Info size={16} className="mt-0.5 shrink-0 text-accent" />
          <span>
            The backend is chosen with environment variables when the server starts, not from this screen. To switch, set <Mono>BOTYARD_DOCUMENTS</Mono> and{" "}
            <Mono>BOTYARD_OBJECTS</Mono> plus the variables listed for that cloud below, then restart the server. Existing data is not moved for you.
          </span>
        </p>
        <div className="flex flex-wrap items-start gap-3">
          <Button loading={test.isPending} onClick={() => test.mutate()}>
            Test connection
          </Button>
          {(test.data || test.error) && <StorageTest result={test.data} error={test.error} at={test.submittedAt} />}
        </div>
      </Card>

      <ul className="m-0 grid list-none grid-cols-[repeat(auto-fit,minmax(min(300px,100%),1fr))] items-start gap-3 p-0">
        {groupByCloud(drivers).map((c) => (
          <li key={c.cloud}>
            <CloudCard group={c} />
          </li>
        ))}
      </ul>
    </SettingsSection>
  );
}

function ActiveDriver({ kind, variable, driver, label }: { kind: string; variable: string; driver: string; label: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="label-caps">{kind}</span>
      <strong className="font-semibold">{label}</strong>
      <Mono className="text-[12px] text-subtle">
        {variable}={driver}
      </Mono>
    </div>
  );
}

function StorageTest({ result, error, at }: { result?: StorageTestResult; error: Error | null; at: number }) {
  if (error || !result) {
    return (
      <p role="status" className="m-0 flex-[1_1_320px] rounded-control bg-sunken px-3 py-2.5 text-[13px] text-danger">
        {errorMessage(error)}
      </p>
    );
  }
  const ok = result.documents.ok && result.objects.ok;
  return (
    <div role="status" className="flex flex-[1_1_320px] flex-col gap-1 rounded-control bg-sunken px-3 py-2.5 text-[13px]">
      <span className={cn("flex items-center gap-2 font-semibold", ok ? "text-ready" : "text-danger")}>
        {ok ? <Icon.Check size={16} /> : <Icon.Alert size={16} />}
        {ok ? "Connection works" : "Connection failed"}
      </span>
      {(["documents", "objects"] as const).map((k) => (
        <span key={k} className="flex flex-wrap gap-x-2">
          <Mono className="text-[12px]">{k}</Mono>
          <span className={cn("text-[12px]", !result[k].ok && "text-danger")}>{result[k].message}</span>
          <Mono className="text-[12px] text-subtle">{result[k].latencyMs} ms</Mono>
        </span>
      ))}
      <Mono className="text-[12px] text-subtle">checked {clockTime(at)}</Mono>
    </div>
  );
}

function CloudCard({ group }: { group: ReturnType<typeof groupByCloud>[number] }) {
  const docs = group.drivers.filter((d) => d.kind === "documents");
  const objs = group.drivers.filter((d) => d.kind === "objects");
  return (
    <Card className={cn("flex h-full flex-col gap-3 p-4", group.active && "border-2 border-accent p-[15px]")} aria-label={`${group.title} storage`}>
      <div className="flex items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-col">
          <strong className="font-semibold">{group.title}</strong>
          <span className="text-[13px] text-subtle">{group.services}</span>
          <span className="text-[12px] text-subtle">{group.fit}</span>
        </div>
        {group.active && <Pill tone="accent">In use</Pill>}
      </div>
      <CodeBlock className="rounded-control text-[12px]" label={`${group.title} driver settings`}>
        {docs.map((d) => `BOTYARD_DOCUMENTS=${d.driver}`).join("  # or\n")}
        {"\n"}
        {objs.map((d) => `BOTYARD_OBJECTS=${d.driver}`).join("  # or\n")}
      </CodeBlock>
      {group.env.length === 0 ? (
        <p className="m-0 text-[12px] text-subtle">No other variables needed.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col p-0" aria-label={`${group.title} environment variables`}>
          {group.env.map((v) => (
            <li key={v.name} className="flex items-start gap-2 border-t border-line py-2 first:border-t-0 first:pt-0">
              <span className={cn("mt-[5px] shrink-0", v.set ? "text-ready" : "text-idle")}>
                <StatusDot hollow={!v.set} />
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex flex-wrap items-baseline gap-x-2">
                  <Mono className="break-all text-[12px] font-medium">{v.name}</Mono>
                  <span className={cn("text-[12px]", v.set ? "text-ready" : "text-subtle")}>{v.set ? "set" : "not set"}</span>
                  {v.required && <span className="text-[12px] text-subtle">· required</span>}
                  {v.secret && <span className="text-[12px] text-subtle">· secret</span>}
                </span>
                <span className="text-[12px] text-subtle">{v.description}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
