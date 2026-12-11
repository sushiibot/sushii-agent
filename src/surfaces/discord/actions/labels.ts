import type { PermissionFlag } from "../../../core/tools/serverActions/ops.ts";

// Names as the Discord client shows them, so approvers can find them in Server Settings.
const OVERRIDES: Partial<Record<PermissionFlag, string>> = {
  CreateInstantInvite: "Create Invite",
  ManageGuild: "Manage Server",
  ViewGuildInsights: "View Server Insights",
  ManageGuildExpressions: "Manage Expressions",
  CreateGuildExpressions: "Create Expressions",
  ModerateMembers: "Timeout Members",
  UseVAD: "Use Voice Activity",
  SendTTSMessages: "Send Text-to-Speech Messages",
  UseEmbeddedActivities: "Use Activities",
};

const LOWERCASE_WORDS = new Set(["in", "to", "of", "and"]);

export function permissionLabel(flag: PermissionFlag | string): string {
  const override = OVERRIDES[flag as PermissionFlag];
  if (override) return override;
  const words = flag.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) ?? [flag];
  return words
    .map((w, i) => (i > 0 && LOWERCASE_WORDS.has(w.toLowerCase()) ? w.toLowerCase() : w))
    .join(" ");
}

/** "a", "a and b", "a, b and c". */
export function joinNatural(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}
