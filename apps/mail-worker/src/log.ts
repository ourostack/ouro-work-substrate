export interface ServiceLogEntry {
  level?: "info" | "warn" | "error"
  event: string
  message: string
  meta?: Record<string, unknown>
}

// One JSON line per event; Workers Logs keeps console output. Never log keys, tokens or mail content.
export function logEvent(entry: ServiceLogEntry): void {
  console.log(JSON.stringify({
    level: entry.level ?? "info",
    time: new Date().toISOString(),
    component: "mail-worker",
    event: entry.event,
    message: entry.message,
    ...(entry.meta ? { meta: entry.meta } : {}),
  }))
}
