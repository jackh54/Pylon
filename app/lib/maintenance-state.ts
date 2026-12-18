import type { MaintenanceState } from "@server/services/status";

export const MAINTENANCE_STATE: Record<MaintenanceState, { label: string; tone: "maint" | "neutral" | "up" }> = {
  scheduled: { label: "Scheduled", tone: "neutral" },
  in_progress: { label: "In progress", tone: "maint" },
  completed: { label: "Completed", tone: "up" },
};
