import { describe, expect, test } from "bun:test";
import type { Message } from "discord.js";
import { isAutoModEligible } from "./autoModTrigger.ts";

const cfg = { allowedRoles: ["mods"], modRoleId: "modrole", alertsChannelId: "alerts" };

function message(pinged: string[], senderRoles: string[] = []): Message {
  return {
    mentions: { roles: new Set(pinged) },
    member: { roles: { cache: { hasAny: (...ids: string[]) => ids.some((id) => senderRoles.includes(id)) } } },
  } as unknown as Message;
}

describe("isAutoModEligible", () => {
  test("requires an explicit ping of the mod role", () => {
    expect(isAutoModEligible(message(["modrole"]), cfg)).toBe(true);
    expect(isAutoModEligible(message([]), cfg)).toBe(false);
    expect(isAutoModEligible(message(["other"]), cfg)).toBe(false);
  });

  test("limits who can trigger only when trigger roles are configured", () => {
    const limited = { ...cfg, autoModTriggerRoleIds: ["helper"] };
    expect(isAutoModEligible(message(["modrole"]), limited)).toBe(false);
    expect(isAutoModEligible(message(["modrole"], ["helper"]), limited)).toBe(true);
  });
});
