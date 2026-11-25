import type { Bot } from "@botyard/core";
import { botSubtitle } from "./modelInfo.ts";

/** "Research · anthropic/claude-sonnet" for admins, "Research" for members. Renders nothing when there is neither. */
export function BotSubtitleLine({ bot }: { bot: Pick<Bot, "role" | "routing"> }) {
  const { role, model } = botSubtitle(bot);
  if (!role && !model) return null;
  return (
    <span className="truncate text-[12px] text-subtle">
      {role}
      {role && model && " · "}
      {model && <span className="font-mono">{model}</span>}
    </span>
  );
}
