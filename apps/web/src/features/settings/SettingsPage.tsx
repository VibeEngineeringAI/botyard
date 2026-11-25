import { useQuery } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { useEffect } from "react";
import type { SettingsView } from "@botyard/core";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { qk } from "../../lib/queryKeys.ts";
import { Card, DefinitionList, ListSkeleton, Mono, PageHeader, Pill, QueryState } from "../../ui/index.ts";
import { DeviceSettings } from "./DeviceSettings.tsx";
import { ProvidersSection } from "./ProvidersSection.tsx";
import { SettingsSection } from "./SettingsSection.tsx";
import { StorageSection } from "./StorageSection.tsx";

const sections = [
  { id: "providers", label: "Model providers" },
  { id: "storage", label: "Storage" },
  { id: "server", label: "Server" },
  { id: "device", label: "This device" },
] as const;

/** /settings: model providers, storage, server facts, and this device's preferences. */
export function SettingsPage() {
  const settings = useQuery({ queryKey: qk.settings, queryFn: api.settings.get });
  const hash = useRouterState({ select: (s) => s.location.hash });

  // Deep links such as /settings#providers (the bot editor links there).
  useEffect(() => {
    if (hash) document.getElementById(hash)?.scrollIntoView({ block: "start" });
  }, [hash, settings.isSuccess]);

  return (
    <div className="flex min-w-0 flex-1">
      <aside aria-label="Settings sections" className="hidden w-[280px] shrink-0 flex-col border-r border-line bg-surface shell:flex">
        <div className="flex min-h-14 items-center border-b border-line px-4">
          <h2 className="m-0 font-display text-[18px] font-semibold">Settings</h2>
        </div>
        <nav className="flex flex-col gap-0.5 p-2">
          {sections.map((s) => (
            <a
              key={s.id}
              href={`#${s.id}`}
              aria-current={hash === s.id ? "location" : undefined}
              onClick={(e) => {
                // Scroll the content column without adding a history entry per click.
                e.preventDefault();
                document.getElementById(s.id)?.scrollIntoView({ behavior: "smooth", block: "start" });
              }}
              className={cn("flex h-9 items-center rounded-control px-2.5 text-[14px] text-ink hover:bg-sunken hover:no-underline", hash === s.id && "bg-sunken font-medium")}
            >
              {s.label}
            </a>
          ))}
        </nav>
      </aside>
      <main className="flex min-w-0 flex-1 flex-col bg-ground">
        <PageHeader
          title="Settings"
          subtitle={
            settings.data ? (
              <>
                Self-hosted · <Mono>botyard {settings.data.version}</Mono>
              </>
            ) : (
              "Self-hosted"
            )
          }
        />
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-8 p-4 pb-10 shell:p-6">
            <ProvidersSection />
            <QueryState query={settings} loading={<ListSkeleton rows={3} label="Loading settings" />} errorTitle="Couldn't load the server settings">
              {(s) => (
                <>
                  <StorageSection settings={s} />
                  <ServerSection settings={s} />
                </>
              )}
            </QueryState>
            <section id="device" aria-label="This device" className="scroll-mt-4">
              <DeviceSettings />
            </section>
          </div>
        </div>
      </main>
    </div>
  );
}

function ServerSection({ settings }: { settings: SettingsView }) {
  return (
    <SettingsSection id="server" title="Server" description="Facts about the server this app is connected to. They are set with environment variables on the server.">
      <Card className="flex flex-col gap-3 p-4 shell:p-5">
        <DefinitionList
          className="[&_dd]:text-left sm:[&_dd]:text-right"
          items={[
            ["Version", <Mono key="v">{settings.version}</Mono>],
            ["Public URL", <Mono key="u">{settings.publicUrl}</Mono>],
            [
              "API token",
              settings.auth.tokenRequired ? (
                <Pill key="t" tone="ready" dot>
                  Required
                </Pill>
              ) : (
                <Pill key="t" tone="idle" dot="hollow">
                  Not required
                </Pill>
              ),
            ],
          ]}
        />
        <p className="m-0 text-[12px] text-subtle">
          {settings.auth.tokenRequired
            ? "Every app and script needs the token (BOTYARD_API_TOKEN) to use the API."
            : "Anyone who can reach the server can use it. Set BOTYARD_API_TOKEN on the server to require a token."}{" "}
          Webhooks and links use the public URL (BOTYARD_PUBLIC_URL).
        </p>
      </Card>
    </SettingsSection>
  );
}
