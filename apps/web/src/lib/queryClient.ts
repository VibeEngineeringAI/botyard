import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "./api.ts";

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 15_000,
        // Live events invalidate what changed, so refetch-on-focus is just a safety net.
        refetchOnWindowFocus: true,
        // A 4xx won't fix itself by retrying (404 = route not built yet, 401 = no token).
        retry: (count, err) => !(err instanceof ApiError && err.status >= 400 && err.status < 500) && count < 2,
      },
      mutations: { retry: false },
    },
  });
}
