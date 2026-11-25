import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import "./styles.css";
import { initTheme } from "./lib/theme.ts";
import { createQueryClient } from "./lib/queryClient.ts";
import { ToastProvider } from "./ui/index.ts";

initTheme();

// Dev fixtures replace the network before anything fetches (see src/dev/).
if (import.meta.env.DEV) {
  const { maybeInstallFixtures } = await import("./dev/fixtures.ts");
  maybeInstallFixtures();
}

const { router } = await import("./app/router.tsx");
const queryClient = createQueryClient();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <RouterProvider router={router} />
      </ToastProvider>
    </QueryClientProvider>
  </StrictMode>,
);
