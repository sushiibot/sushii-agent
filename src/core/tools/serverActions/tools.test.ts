import { describe, expect, test } from "bun:test";
import type { ServerActionsHost, ToolContext, ToolEntry } from "../../contracts.ts";
import "../hosts.ts";
import type { Op } from "./ops.ts";
import { addOpsToDraft, type DraftTool } from "./schema.ts";
import {
  discardDraftEntry,
  draftChannelChangesEntry,
  draftPermissionChangesEntry,
  draftRoleChangesEntry,
  draftServerSettingsEntry,
  getAutomodRuleEntry,
  getChannelTreeEntry,
  getChannelPermissionsEntry,
  listPendingApprovalsEntry,
  SERVER_ACTIONS_TOOL_ENTRIES,
  submitChangesEntry,
} from "./tools.ts";

const GUILD = "1000";

function fakeHost(overrides: Partial<ServerActionsHost> = {}) {
  const draft: Op[] = [];
  const submits: { ownerTainted: boolean }[] = [];
  const host = {
    addOps: (tool: DraftTool, ops: unknown[]) => addOpsToDraft(draft, tool, ops, { guildId: GUILD, parentOf: () => undefined }),
    discardDraft: () => draft.splice(0).length,
    submit: async (args: { ownerTainted: boolean }) => (submits.push(args), { approvalId: "abc123defg", lines: ["**Lock <#3000>**: only <@&4000> can post"] }),
    listPending: async () => [],
    ...overrides,
  } as unknown as ServerActionsHost;
  return { host, draft, submits };
}

function ctxFor(host: ServerActionsHost, owner: ToolContext["owner"] = { surface: "discord", userId: "user-1", username: "alice" } as ToolContext["owner"]) {
  return { space: { surface: "discord", spaceId: GUILD }, owner, serverActions: host } as unknown as ToolContext & { serverActions: ServerActionsHost };
}

async function run(entry: ToolEntry<"serverActions">, input: Record<string, unknown>, ctx: ReturnType<typeof ctxFor>): Promise<string> {
  return (await entry.execute(input, ctx)).content;
}

describe("draft tools", () => {
  test("result text on success", async () => {
    const { host } = fakeHost();
    const out = await run(draftChannelChangesEntry, { ops: [{ kind: "channel.sync", channel: "3000" }] }, ctxFor(host));
    expect(out).toBe("Added 1 op(s) to the draft (1 total). Not posted and not applied yet: call submit_changes when the whole plan is drafted.");
    const out2 = await run(draftRoleChangesEntry, { ops: [{ kind: "role.edit", role: "4000", name: "a" }, { kind: "role.edit", role: "4001", name: "b" }] }, ctxFor(host));
    expect(out2).toBe("Added 2 op(s) to the draft (3 total). Not posted and not applied yet: call submit_changes when the whole plan is drafted.");
  });

  test("validation errors come back as the result", async () => {
    const { host, draft } = fakeHost();
    const out = await run(draftServerSettingsEntry, { ops: [{ kind: "server.edit", afkTimeoutSeconds: 5 }] }, ctxFor(host));
    expect(out).toStartWith("Nothing was added. Fix these and call draft_server_settings again:\nops[0].afkTimeoutSeconds:");
    expect(draft).toEqual([]);
  });

  test("parallel executes keep call order", async () => {
    const { host, draft } = fakeHost();
    const ctx = ctxFor(host);
    const slowRead = { ...getChannelTreeEntry, execute: async () => (await new Promise((r) => setTimeout(r, 5)), { content: "" }) };
    await Promise.all([
      run(draftRoleChangesEntry, { ops: [{ kind: "role.create", ref: "mods", name: "Mods" }] }, ctx),
      slowRead.execute(),
      run(draftChannelChangesEntry, { ops: [{ kind: "channel.create", name: "mods", type: "text", overwrites: [{ target: { type: "role", id: "$ref:mods" }, flags: { ViewChannel: "allow" } }] }] }, ctx),
      run(draftPermissionChangesEntry, { ops: [{ kind: "channel.lock", channel: "3000", allowRoles: ["$ref:mods"] }] }, ctx),
      run(draftServerSettingsEntry, { ops: [{ kind: "server.edit", verificationLevel: "high" }] }, ctx),
    ]);
    expect(draft.map((o) => o.kind)).toEqual(["role.create", "channel.create", "channel.lock", "server.edit"]);
  });

  test("addOps runs before the first await in execute", () => {
    const { host, draft } = fakeHost();
    void draftChannelChangesEntry.execute({ ops: [{ kind: "channel.sync", channel: "3000" }] }, ctxFor(host));
    expect(draft).toHaveLength(1);
  });
});

describe("submit_changes", () => {
  test("success text and lines", async () => {
    const { host, submits } = fakeHost();
    const out = await run(submitChangesEntry, {}, ctxFor(host));
    expect(out).toBe(
      "Queued for approval (#abc123defg). NOT applied yet: a person with the required permissions must approve it in Discord. Do not re-propose or re-check until it's decided.\n- **Lock <#3000>**: only <@&4000> can post",
    );
    expect(submits).toEqual([{ ownerTainted: false }]);
  });

  test("passes ownerTainted when the owner is null", async () => {
    const { host, submits } = fakeHost();
    await run(submitChangesEntry, {}, ctxFor(host, null));
    expect(submits).toEqual([{ ownerTainted: true }]);
  });

  test("errors tell the model to discard and re-draft", async () => {
    const { host } = fakeHost({ submit: async () => ({ errors: ["op 1 (channel.sync): Unknown channel 3000", "op 2 (role.edit): role is above the bot"] }) });
    const out = await run(submitChangesEntry, {}, ctxFor(host));
    expect(out).toBe(
      "Not submitted. The draft is unchanged; fix it with discard_draft and re-draft the corrected plan, then call submit_changes again:\n- op 1 (channel.sync): Unknown channel 3000\n- op 2 (role.edit): role is above the bot",
    );
  });
});

describe("other tools", () => {
  test("discard_draft", async () => {
    const { host } = fakeHost();
    expect(await run(discardDraftEntry, {}, ctxFor(host))).toBe("The draft was already empty.");
    await run(draftChannelChangesEntry, { ops: [{ kind: "channel.sync", channel: "3000" }] }, ctxFor(host));
    expect(await run(discardDraftEntry, {}, ctxFor(host))).toBe("Discarded 1 op(s) from the draft. Nothing was posted or applied.");
  });

  test("list_pending_approvals", async () => {
    const { host: empty } = fakeHost();
    expect(await run(listPendingApprovalsEntry, {}, ctxFor(empty))).toBe("(no pending approvals)");
    const { host } = fakeHost({ listPending: async () => [{ id: "abc", requesterId: "9", lines: ["a", "b"], expiresAt: 1_800_000_000_000 }] });
    expect(await run(listPendingApprovalsEntry, {}, ctxFor(host))).toBe("#abc requested by u:9, expires t:1800000000:R\n  - a\n  - b");
  });

  test("get_channel_permissions formats overwrites and @everyone", async () => {
    const { host } = fakeHost({
      getChannelPermissions: async () => ({
        channelId: "3000",
        channelName: "general",
        parentId: "2000",
        permissionsLocked: false,
        overwrites: [
          { type: "role", id: GUILD, name: "@everyone", allow: [], deny: ["SendMessages"] },
          { type: "role", id: "4000", name: "Staff", allow: ["SendMessages"], deny: [] },
        ],
        everyoneEffective: ["ViewChannel"],
      }),
    });
    expect(await run(getChannelPermissionsEntry, { channel_id: "3000" }, ctxFor(host))).toBe(
      [
        "c:3000 #general in c:2000 synced: no",
        "overwrites (2):",
        "  @everyone [role] allow: (none) | deny: SendMessages",
        "  r:4000 (Staff) [role] allow: SendMessages | deny: (none)",
        "@everyone effective: ViewChannel",
      ].join("\n"),
    );
  });

  test("get_channel_tree indents children and marks sync state", async () => {
    const { host } = fakeHost({
      getChannelTree: async () => [
        { id: "2000", name: "Info", type: "category", parentId: null, position: 0, isPrivate: false, synced: null },
        { id: "3000", name: "rules", type: "text", parentId: "2000", position: 0, isPrivate: false, synced: true },
        { id: "3001", name: "Lounge", type: "voice", parentId: "2000", position: 0, isPrivate: true, synced: false },
      ],
    });
    expect(await run(getChannelTreeEntry, {}, ctxFor(host))).toBe(
      ["▸ Info (c:2000) [category]", "  #rules (c:3000) [text, synced]", "  #Lounge (c:3001) [voice, private, not synced]"].join("\n"),
    );
  });
});

describe("get_automod_rule", () => {
  const rule = {
    id: "5000",
    name: "Links",
    trigger: "keyword",
    enabled: true,
    creatorId: "1",
    keywords: ["a", "b"],
    regex: [],
    allow: ["c"],
    presets: [],
    mentionLimit: null,
    mentionRaidProtection: null,
    actions: [{ type: "block_message" as const }, { type: "send_alert_message" as const, channelId: "3000" }],
    exemptRoleIds: ["4000"],
    exemptChannelIds: [],
  };

  test("without an id lists every rule compactly", async () => {
    const asked: (string | undefined)[] = [];
    const { host } = fakeHost({ getAutomodRules: async (id?: string) => (asked.push(id), [rule]) });
    expect(await run(getAutomodRuleEntry, {}, ctxFor(host))).toBe('rule "Links" (id:5000) [keyword] enabled · 2 keyword(s), 1 allowed · actions: block_message, send_alert_message → c:3000');
    expect(asked).toEqual([undefined]);
  });

  test("with an id shows the rule in full", async () => {
    const { host } = fakeHost({ getAutomodRules: async () => [rule] });
    expect(await run(getAutomodRuleEntry, { rule_id: "5000" }, ctxFor(host))).toBe(
      [
        'rule "Links" (id:5000) [keyword] enabled',
        "keywords (2): a, b",
        "allow (1): c",
        "actions: block_message, send_alert_message → c:3000",
        "exempt roles: r:4000",
        "exempt channels: (none)",
      ].join("\n"),
    );
  });
});

describe("tool definitions", () => {
  test("every entry requires the serverActions host and has unique names", () => {
    const names = SERVER_ACTIONS_TOOL_ENTRIES.map((e) => e.name);
    expect(new Set(names).size).toBe(names.length);
    for (const e of SERVER_ACTIONS_TOOL_ENTRIES) {
      expect(e.requiresHosts).toEqual(["serverActions"]);
      expect(e.definition.name).toBe(e.name);
    }
  });

  test("parameter schemas avoid constructs some providers reject", () => {
    for (const e of SERVER_ACTIONS_TOOL_ENTRIES) {
      const json = JSON.stringify(e.definition.parameters);
      expect(json).not.toContain('"oneOf"');
      expect(json).not.toContain('"anyOf"');
      expect(json).not.toContain('"additionalProperties"');
      expect(json).not.toMatch(/"type":\[/);
      expect(json).not.toMatch(/"enum":\[\d/);
    }
  });

  test("draft descriptions state scope, workflow and $ref rules", () => {
    const drafts = SERVER_ACTIONS_TOOL_ENTRIES.filter((e) => e.name.startsWith("draft_"));
    expect(drafts).toHaveLength(5);
    for (const e of drafts) {
      const d = e.definition.description;
      expect(d).toContain("Server configuration only");
      expect(d).toContain("never deletes channels, roles or rules");
      expect(d).toContain("Read the current state first");
      expect(d).toContain("submit_changes once");
      expect(d).toContain('"$ref:<ref>"');
      expect(d).toContain('1-64 letters, digits, "_" or "-"');
    }
    const role = draftRoleChangesEntry.definition.description;
    expect(role).toContain("role.edit and role.move can't target a role created in the same draft");
    expect(role).toContain("can't contain any other positioned role op");
    const automod = SERVER_ACTIONS_TOOL_ENTRIES.find((e) => e.name === "draft_automod_changes")!.definition.description;
    expect(automod).toContain("Timeout actions only work on keyword and mention_spam rules");
    expect(automod).toContain("automod.edit can't target a rule created in the same draft");
  });
});
