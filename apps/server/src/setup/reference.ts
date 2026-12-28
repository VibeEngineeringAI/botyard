import { SETTINGS, type Setting } from "./catalog.ts";

const accepts = ({ kind }: Setting): string => {
  switch (kind.type) {
    case "flag": return "`1` or `0`";
    case "choice": return kind.values.map((value) => `\`${value}\``).join(", ");
    case "url": return "address";
    case "text": return "text";
    default: return kind.max !== undefined ? `${kind.min ?? 0} to ${kind.max}` : "number";
  }
};

/** docs/SETTINGS.md. */
export function settingsReference(): string {
  const titles = [...new Set(SETTINGS.map((setting) => setting.group))];
  return [
    "# Settings",
    "",
    "<!-- Generated from apps/server/src/setup/catalog.ts by `pnpm botyard docs`. Do not edit. -->",
    "",
    "Environment variables the server reads. Most installs need only the few that `pnpm botyard setup` writes.",
    "`pnpm botyard doctor` finds misspelt names and unusable values. An empty value counts as unset.",
    "[RUNNING.md](RUNNING.md) explains the larger ones in detail.",
    ...titles.flatMap((title) => [
      "", `## ${title}`, "",
      "| Setting | Accepts | Default | What it does |", "|---|---|---|---|",
      ...SETTINGS.filter((s) => s.group === title).map((s) => `| \`${s.name}\` | ${accepts(s)} | ${s.default ?? ""} | ${s.summary}${s.secret ? " **Secret.**" : ""} |`),
    ]),
    "",
  ].join("\n");
}
