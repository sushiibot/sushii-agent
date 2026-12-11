import { describe, expect, test } from "bun:test";
import { OverwriteType, PermissionFlagsBits as P } from "discord.js";
import {
  applyFlags,
  bitsToFlags,
  everyoneCanView,
  humanizeFlag,
  memberPermissionsWith,
  NO_BITS,
  overwriteDiffLines,
  riskyGrants,
  sameOverwriteMaps,
  toggledBits,
} from "./overwriteDiff.ts";

describe("toggledBits", () => {
  test("inherit → allow and inherit → deny toggle the bit", () => {
    expect(toggledBits(NO_BITS, applyFlags(NO_BITS, { SendMessages: "allow" }))).toBe(P.SendMessages);
    expect(toggledBits(NO_BITS, applyFlags(NO_BITS, { SendMessages: "deny" }))).toBe(P.SendMessages);
  });

  test("allow → deny toggles once", () => {
    const before = { allow: P.SendMessages, deny: 0n };
    expect(toggledBits(before, applyFlags(before, { SendMessages: "deny" }))).toBe(P.SendMessages);
  });

  test("deny → inherit counts as a toggle", () => {
    const before = { allow: 0n, deny: P.AddReactions };
    expect(toggledBits(before, applyFlags(before, { AddReactions: "inherit" }))).toBe(P.AddReactions);
  });

  test("clear toggles every set bit", () => {
    const before = { allow: P.SendMessages | P.EmbedLinks, deny: P.AddReactions };
    expect(bitsToFlags(toggledBits(before, NO_BITS))).toEqual(["AddReactions", "SendMessages", "EmbedLinks"]);
  });

  test("unchanged flags don't toggle", () => {
    const before = { allow: P.SendMessages, deny: 0n };
    expect(toggledBits(before, applyFlags(before, { SendMessages: "allow" }))).toBe(0n);
  });
});

describe("overwriteDiffLines", () => {
  test("writes the verb out every time", () => {
    const before = { allow: 0n, deny: P.SendMessages | P.AddReactions };
    const after = applyFlags(before, { SendMessages: "allow", AddReactions: "inherit" });
    expect(overwriteDiffLines(before, after)).toEqual([
      "- deny  Add Reactions",
      "  inherit Add Reactions",
      "- deny  Send Messages",
      "+ allow Send Messages",
    ]);
  });

  test("a new deny is a single + line", () => {
    expect(overwriteDiffLines(NO_BITS, applyFlags(NO_BITS, { ViewChannel: "deny" }))).toEqual(["+ deny  View Channel"]);
  });
});

test("humanizeFlag", () => {
  expect(humanizeFlag("SendMessagesInThreads")).toBe("Send Messages In Threads");
  expect(humanizeFlag("ManageRoles")).toBe("Manage Permissions");
});

test("riskyGrants only reports newly allowed risky flags", () => {
  expect(riskyGrants(NO_BITS, { allow: P.ManageMessages | P.SendMessages, deny: 0n })).toEqual(["ManageMessages"]);
  expect(riskyGrants({ allow: P.ManageMessages, deny: 0n }, { allow: P.ManageMessages, deny: 0n })).toEqual([]);
});

test("everyoneCanView applies the @everyone overwrite to the base role", () => {
  const g = "1";
  expect(everyoneCanView(P.ViewChannel, g, {})).toBe(true);
  expect(everyoneCanView(P.ViewChannel, g, { [g]: { type: OverwriteType.Role, allow: "0", deny: P.ViewChannel.toString() } })).toBe(false);
  expect(everyoneCanView(0n, g, { [g]: { type: OverwriteType.Role, allow: P.ViewChannel.toString(), deny: "0" } })).toBe(true);
});

test("sameOverwriteMaps treats an empty overwrite as absent", () => {
  expect(sameOverwriteMaps({ a: { type: OverwriteType.Role, allow: "0", deny: "0" } }, {})).toBe(true);
  expect(sameOverwriteMaps({ a: { type: OverwriteType.Role, allow: "1", deny: "0" } }, {})).toBe(false);
});

test("memberPermissionsWith: role allow beats @everyone deny, member deny beats role allow", () => {
  const input = { memberId: "m", isOwner: false, roleIds: ["g", "r"], basePermissions: P.ViewChannel | P.SendMessages, guildId: "g" };
  const ows = {
    g: { type: OverwriteType.Role, allow: "0", deny: (P.ViewChannel | P.SendMessages).toString() },
    r: { type: OverwriteType.Role, allow: (P.ViewChannel | P.SendMessages).toString(), deny: "0" },
    m: { type: OverwriteType.Member, allow: "0", deny: P.SendMessages.toString() },
  };
  expect(memberPermissionsWith(input, ows) & (P.ViewChannel | P.SendMessages)).toBe(P.ViewChannel);
});
