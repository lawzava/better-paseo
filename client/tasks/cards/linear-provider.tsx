import React, { createContext, useMemo, type ReactNode } from "react";
import type { TasksSettings } from "../../../shared/tasks-settings";
import { linearConfig } from "../linear";

export const LinearContext = createContext<ReturnType<typeof linearConfig> | undefined>(undefined);

/** One settings read per board, not per card. A settings change reaches memoized lane rows. */
export function LinearProvider({ hostId, settings, children }: { hostId: string; settings: TasksSettings["linear"]; children: ReactNode }) {
  const { organization, teamKeys } = settings;
  const config = useMemo(() => linearConfig(hostId, { organization, teamKeys }), [hostId, organization, teamKeys]);
  return <LinearContext.Provider value={config}>{children}</LinearContext.Provider>;
}
