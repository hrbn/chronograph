import { useQuery } from "@tanstack/react-query";
import { api } from "../api/client";

export const UI_CONFIG_QUERY_KEY = ["ui-config"] as const;

export function useUiConfig() {
  return useQuery({
    queryKey: UI_CONFIG_QUERY_KEY,
    queryFn: () => api.getUiConfig(),
    staleTime: 60_000,
  });
}
