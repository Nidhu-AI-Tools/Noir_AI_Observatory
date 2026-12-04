import type { HealthCheck, MonitorRegistry } from "@noir/core";

const recoveryThresholdMs = 9 * 60 * 60 * 1000;

export function monitorsNeedingHealthCheck(
  registry: MonitorRegistry,
  checks: HealthCheck[],
  now: Date,
): string[] {
  const latest = new Map<string, number>();
  for (const check of checks) {
    const checkedAt = Date.parse(check.checkedAt);
    if (
      checkedAt <= now.valueOf() &&
      checkedAt > (latest.get(check.monitorId) ?? -Infinity)
    )
      latest.set(check.monitorId, checkedAt);
  }
  return registry.monitors
    .filter(
      ({ id, enabled }) =>
        enabled &&
        now.valueOf() - (latest.get(id) ?? -Infinity) > recoveryThresholdMs,
    )
    .map(({ id }) => id);
}
