import type { Computer } from "@botyard/core";
import { lazyPage } from "../../app/routeLoading.ts";
import { Skeleton } from "../../ui/index.ts";
import { LazyPart } from "../chat/LazyPart.tsx";

const Terminal = lazyPage(() => import("./ExecDrawer.tsx"), "WorkspaceTerminal");
const Files = lazyPage(() => import("./ComputerFiles.tsx"), "ComputerFiles");

export type ComputerTool = "terminal" | "files";

/** Use the same shell session and transfers from the bot's chat and the fleet. */
export function WorkspaceTool({ tool, computer }: { tool: ComputerTool; computer: Computer }) {
  return (
    <LazyPart key={tool} what={tool === "terminal" ? "The terminal" : "The file manager"} fallback={<Skeleton className="h-48 w-full" />}>
      {tool === "terminal" ? <Terminal key={computer.id} computer={computer} inline /> : <Files key={computer.id} computer={computer} />}
    </LazyPart>
  );
}
