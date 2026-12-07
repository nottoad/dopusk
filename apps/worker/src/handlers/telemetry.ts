import { type AppConfig, TELEMETRY_REPORT_URL } from "@dopusk/config";
import {
  type Clock,
  initializeTelemetry,
  runTelemetryReport,
  type WorkerScheduleRegistration,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";

export type TelemetryFetch = (url: string, init: RequestInit) => Promise<Response>;

const TELEMETRY_SCHEDULE = "telemetry.report";
const REQUEST_TIMEOUT_MS = 10_000;

export function createTelemetrySchedule(
  config: AppConfig,
  fetchReport: TelemetryFetch = fetch,
): WorkerScheduleRegistration {
  return {
    name: TELEMETRY_SCHEDULE,
    cron: "0 5 * * *",
    options: { tz: "UTC", retryLimit: 0 },
    handler: async ({ db, clock, signal }) => {
      try {
        await runTelemetryReport(db, config, clock, async (body) => {
          if (signal.aborted) return "unreachable";
          try {
            const response = await fetchReport(TELEMETRY_REPORT_URL, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body,
              credentials: "omit",
              redirect: "manual",
              signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
            });
            await response.body?.cancel().catch(() => undefined);
            if (response.ok) return "sent";
            if (response.status >= 400 && response.status < 500) return "rejected";
          } catch {
            return "unreachable";
          }
          return "unreachable";
        });
      } catch {
        // Usage reporting must never fail or retry a worker job.
      }
    },
  };
}

export async function initializeTelemetrySchedule(
  schedule: WorkerScheduleRegistration,
  db: DopuskDatabase,
  config: AppConfig,
  clock: Clock,
): Promise<void> {
  const firstSendOn = await initializeTelemetry(db, config, clock).catch(() => undefined);
  if (firstSendOn) {
    schedule.cron = `${firstSendOn.getUTCMinutes()} ${firstSendOn.getUTCHours()} * * *`;
  }
}
