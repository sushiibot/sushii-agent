import type { ViolationSeverity } from "../../../modules/moderation/enforcementGuard.ts";

declare module "../../contracts.ts" {
  interface DiscordToolHost {
    /** Why this auto-mod run may not act on the target, or null when it may. Pass channelId for deletions. */
    checkEnforcement(args: { userId: string; channelId?: string; severity: ViolationSeverity }): Promise<string | null>;
  }
}

export const SEVERITY_PARAMETER = {
  type: "string",
  enum: ["severe", "standard"],
  description:
    "Violation severity as defined in the auto-mod instructions. \"standard\" is refused for members past the new-member threshold; use \"severe\" only for violations on the severe list.",
};
