export type ViolationSeverity = "severe" | "standard";

/** What one auto-mod run may act on, fixed by the mod-role ping that started it. */
export interface AutoModScope {
  reporterUserId: string;
  incidentChannelId: string;
}

export const DEFAULT_NEW_MEMBER_THRESHOLD_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Anything but an explicit "severe" keeps the join-date gate on. */
export function parseSeverity(value: unknown): ViolationSeverity {
  return value === "severe" ? "severe" : "standard";
}

/** Refusals decidable without a member lookup. Returns the reason, or null when allowed. */
export function scopeRefusal(scope: AutoModScope | undefined, target: { userId: string; channelId?: string }): string | null {
  if (!scope) return "Enforcement is only available during an auto-mod run.";
  if (!/^\d{15,20}$/.test(target.userId)) return `"${target.userId}" is not a valid user ID. Pass the bare numeric ID.`;
  if (target.userId === scope.reporterUserId) {
    return `Cannot action u:${target.userId} — they are the reporter who triggered this run. Send alert instead.`;
  }
  if (target.channelId !== undefined && target.channelId !== scope.incidentChannelId) {
    return `Cannot delete messages in c:${target.channelId} — only the incident channel c:${scope.incidentChannelId} is in scope.`;
  }
  return null;
}

export function memberRefusal(input: {
  userId: string;
  roleIds: string[];
  joinedAt: number | null;
  immuneRoleIds: string[];
  severity: ViolationSeverity;
  newMemberThresholdDays: number;
  now: number;
}): string | null {
  if (input.roleIds.some((id) => input.immuneRoleIds.includes(id))) {
    return `Cannot action u:${input.userId} — they have a mod-immune role. Send alert instead.`;
  }
  if (input.severity === "severe") return null;
  if (input.joinedAt === null) {
    return `Cannot action u:${input.userId} for a standard violation — their join date is unknown. Send alert instead.`;
  }
  if (input.now - input.joinedAt > input.newMemberThresholdDays * DAY_MS) {
    return `Cannot action u:${input.userId} for a standard violation — they joined more than ${input.newMemberThresholdDays} day(s) ago. Send alert instead.`;
  }
  return null;
}
