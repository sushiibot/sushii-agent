import { describe, expect, test } from "bun:test";
import {
  ComponentType,
  ContainerBuilder,
  MessageFlags,
  type APIContainerComponent,
  type InteractionReplyOptions,
  type InteractionUpdateOptions,
  type MessageCreateOptions,
  type MessageEditOptions,
} from "discord.js";
import { permissionLabel } from "./labels.ts";
import { CARD_TEXT_LIMIT, cardFits, renderCard, renderDenial, renderDetails, renderSubmitError, type ActionPayload } from "./layout.ts";
import type { ApprovalStatus, OpResult, PreparedBatch, PreparedOp, StoredApproval } from "./types.ts";

function op(index: number, summary: string, extra: Partial<PreparedOp> = {}): PreparedOp {
  return {
    index,
    op: { kind: "channel.edit", channel: String(index), name: "x" },
    summary,
    detail: [],
    required: [],
    toggled: [],
    warnings: [],
    dependsOn: [],
    snapshot: null,
    ...extra,
  };
}

function batchOf(ops: PreparedOp[], extra: Partial<PreparedBatch> = {}): PreparedBatch {
  return {
    ops,
    required: [
      { scope: { kind: "guild" }, permissions: ["ManageRoles"] },
      { scope: { kind: "channel", channelId: "77" }, permissions: ["ManageChannels", "ManageRoles"] },
    ],
    warnings: [],
    preparedAt: 0,
    ...extra,
  };
}

function approval(status: ApprovalStatus, extra: Partial<StoredApproval> = {}): StoredApproval {
  return {
    id: "abc123defg",
    guildId: "100",
    threadId: "200",
    messageId: null,
    requesterId: "11",
    requesterTainted: false,
    batch: batchOf([op(0, "**Rename <#1>** → x"), op(1, "**Lock <#2>**")]),
    status,
    results: null,
    decidedBy: status === "pending" || status === "expired" ? null : "22",
    createdAt: 1_000_000,
    expiresAt: 1_700_000_000_000,
    decidedAt: status === "pending" ? null : 1_700_000_100_000,
    ...extra,
  };
}

function texts(p: ActionPayload): string[] {
  return p.components.flatMap((c) => c.components.filter((x) => x.type === ComponentType.TextDisplay).map((x) => (x as { content: string }).content));
}

function buttons(p: ActionPayload): { custom_id: string; style: number; label: string }[] {
  return p.components.flatMap((c) =>
    c.components.filter((x) => x.type === ComponentType.ActionRow).flatMap((row) => (row as { components: { custom_id: string; style: number; label: string }[] }).components),
  );
}

/** Round-trips through the builder so its validators run on the emitted JSON. */
function validate(p: ActionPayload): void {
  for (const c of p.components) new ContainerBuilder(c as APIContainerComponent).toJSON();
  expect(p.allowedMentions).toEqual({ parse: [] });
  expect(p.flags & MessageFlags.IsComponentsV2).toBeTruthy();
}

const ALL_STATUSES: ApprovalStatus[] = ["pending", "applying", "applied", "partial", "failed", "rejected", "expired", "interrupted"];

describe("renderCard", () => {
  test("pending card: header, ops, needs line and three buttons", () => {
    const p = renderCard(approval("pending"));
    validate(p);
    expect(p.flags & MessageFlags.Ephemeral).toBe(0);
    expect(p.components[0]!.accent_color).toBe(0xf0b232);
    const [body, footer] = texts(p);
    expect(body).toBe("<@11> wants to change server settings\n\n- **Rename <#1>** → x\n- **Lock <#2>**");
    expect(footer).toBe("-# Needs Manage Roles, plus Manage Channels and Manage Roles in <#77> · expires <t:1700000000:R>");
    expect(buttons(p)).toEqual([
      expect.objectContaining({ custom_id: "sa:abc123defg:approve", label: "Approve", style: 3 }),
      expect.objectContaining({ custom_id: "sa:abc123defg:reject", label: "Reject", style: 4 }),
      expect.objectContaining({ custom_id: "sa:abc123defg:details", label: "Details", style: 2 }),
    ]);
  });

  test("tainted requester and deduped warnings", () => {
    const batch = batchOf([op(0, "a")], {
      warnings: [
        { kind: "risky_grant", text: "grants **Administrator**" },
        { kind: "risky_grant", text: "grants **Administrator**" },
        { kind: "private_to_public", text: "<#5> becomes public" },
      ],
    });
    const [body] = texts(renderCard(approval("pending", { requesterTainted: true, batch })));
    expect(body).toBe("<@11> wants to change server settings (in a multi-user thread)\n⚠️ grants **Administrator**\n⚠️ <#5> becomes public\n\n- a");
  });

  test.each(ALL_STATUSES)("%s renders, validates, and has buttons only when pending", (status) => {
    const p = renderCard(approval(status));
    validate(p);
    expect(buttons(p).length).toBe(status === "pending" ? 3 : 0);
  });

  test("footers and accents per status", () => {
    const allApplied: OpResult[] = [{ index: 0, status: "applied" }, { index: 1, status: "applied" }];
    const cases: [StoredApproval, string, number][] = [
      [approval("applied", { results: allApplied }), "-# ✅ Approved by <@22> <t:1700000100:R>", 0x23a55a],
      [approval("partial", { results: [{ index: 0, status: "applied" }, { index: 1, status: "failed", error: "x" }] }), "-# ⚠️ Partly applied · approved by <@22>. Ask the agent to retry the rest.", 0xe67e22],
      [approval("failed", { results: [{ index: 0, status: "failed", error: "x" }, { index: 1, status: "skipped", dependsOn: 0 }] }), "-# ❌ Failed · approved by <@22>. Nothing was changed.", 0xda373c],
      [approval("failed", { results: [{ index: 0, status: "applied" }, { index: 1, status: "failed", error: "x" }] }), "-# ⚠️ Partly applied · approved by <@22>. Ask the agent to retry the rest.", 0xe67e22],
      [approval("failed", { results: [{ index: 0, status: "drifted", error: "d" }, { index: 1, status: "skipped", dependsOn: 0 }] }), "-# ❌ Failed · approved by <@22>. Nothing was changed.", 0xe67e22],
      [approval("partial", { batch: batchOf([op(0, "a")]), results: [{ index: 0, status: "partial", error: "placed wrong", createdId: "9" }] }), "-# ⚠️ Partly applied · approved by <@22>. Ask the agent to retry the rest.", 0xe67e22],
      [approval("failed", { batch: batchOf([op(0, "a")]), results: [{ index: 0, status: "partial", error: "placed wrong" }] }), "-# ⚠️ Partly applied · approved by <@22>. Ask the agent to retry the rest.", 0xe67e22],
      [approval("rejected"), "-# Rejected by <@22> · nothing changed", 0x80848e],
      [approval("expired"), "-# Expired · nothing changed", 0x80848e],
      [approval("interrupted"), "-# ⚠️ Interrupted while applying. Check the server before asking again.", 0xda373c],
    ];
    for (const [a, footer, accent] of cases) {
      const p = renderCard(a);
      expect(texts(p)[1]).toBe(footer);
      expect(p.components[0]!.accent_color).toBe(accent);
    }
  });

  test("per-op prefixes only when results are mixed", () => {
    const mixed = approval("partial", {
      batch: batchOf([op(0, "a"), op(1, "b"), op(2, "c"), op(3, "d")]),
      results: [
        { index: 0, status: "applied", note: "id 5" },
        { index: 1, status: "failed", error: "Missing Permissions (50013)" },
        { index: 2, status: "skipped", dependsOn: 1 },
        { index: 3, status: "drifted", error: "x" },
      ],
    });
    expect(texts(renderCard(mixed))[0]).toBe(
      "<@11> wants to change server settings\n\n- ✅ a (id 5)\n- ❌ b: Missing Permissions (50013)\n- ⏭️ c\n- ⚠️ d: changed since this was proposed",
    );
    const partial = approval("partial", { batch: batchOf([op(0, "a")]), results: [{ index: 0, status: "partial", error: "created <@&9>, not placed" }] });
    expect(texts(renderCard(partial))[0]).toBe("<@11> wants to change server settings\n\n- ⚠️ a: partly applied: created <@&9>, not placed");
    const clean = approval("applied", { results: [{ index: 0, status: "applied" }, { index: 1, status: "applied" }] });
    expect(texts(renderCard(clean))[0]).toBe("<@11> wants to change server settings\n\n- **Rename <#1>** → x\n- **Lock <#2>**");
  });

  test("truncates op lines to fit 4000 chars total", () => {
    const ops = Array.from({ length: 200 }, (_, i) => op(i, `**Edit <#${i}>**: ${"long text ".repeat(8)}`));
    const p = renderCard(approval("pending", { batch: batchOf(ops, { warnings: [{ kind: "many_channels", text: "touches many channels" }] }) }));
    validate(p);
    const all = texts(p);
    expect(all.join("").length).toBeLessThanOrEqual(CARD_TEXT_LIMIT);
    const lines = all[0]!.split("\n");
    expect(lines[0]).toBe("<@11> wants to change server settings");
    expect(lines[1]).toBe("⚠️ touches many channels");
    expect(lines[3]).toStartWith("- **Edit <#0>**");
    const last = lines[lines.length - 1]!;
    const shown = lines.filter((l) => l.startsWith("- **Edit")).length;
    expect(last).toBe(`- …and ${200 - shown} more (see Details)`);
    expect(all[1]).toStartWith("-# Needs");
    expect(buttons(p).map((b) => b.label)).toEqual(["Reject", "Details"]);
    expect(cardFits(approval("pending", { batch: batchOf(ops) }))).toBe(false);
    expect(cardFits(approval("pending"))).toBe(true);
  });
});

describe("renderDetails", () => {
  test("inline sections with text and diff blocks", () => {
    const p = renderDetails(batchOf([
      op(0, "Lock <#1>", { detail: [{ kind: "diff", title: "@everyone", lines: ["- allow Send Messages", "+ deny Send Messages"] }] }),
      op(1, "Rename <#2>", { detail: [{ kind: "text", text: "old → new" }] }),
    ]));
    validate(p);
    expect(p.flags & MessageFlags.Ephemeral).toBeTruthy();
    expect(p.files).toBeUndefined();
    expect(texts(p)[0]).toBe("**Lock <#1>**\n@everyone\n```diff\n- allow Send Messages\n+ deny Send Messages\n```\n\n**Rename <#2>**\nold → new");
  });

  test("overflows to an attached changes.md", async () => {
    const ops = Array.from({ length: 60 }, (_, i) => op(i, `Edit <#${i}>`, { detail: [{ kind: "diff", lines: Array.from({ length: 10 }, (_, j) => `+ allow Permission ${j}`) }] }));
    const p = renderDetails(batchOf(ops));
    validate(p);
    expect(p.flags & MessageFlags.Ephemeral).toBeTruthy();
    const file = p.components[0]!.components.find((c) => c.type === ComponentType.File) as { file: { url: string } } | undefined;
    expect(file?.file.url).toBe("attachment://changes.md");
    expect(p.files).toHaveLength(1);
    expect(p.files![0]!.name).toBe("changes.md");
    const md = (p.files![0]!.attachment as Buffer).toString("utf8");
    expect(md).toContain("**Edit <#59>**");
    expect(md).toContain("+ allow Permission 9");
    const summary = texts(p).join("");
    expect(summary.length).toBeLessThanOrEqual(3500);
    expect(summary).toContain("changes.md");
  });
});

test("summaries already containing bold are not double-bolded in Details", () => {
  const p = renderDetails(batchOf([op(0, "**Lock <#1>**: only <@&2> can post")]));
  expect(texts(p)[0]).toBe("**Lock <#1>: only <@&2> can post**");
});

test("payloads are assignable to discord.js send/edit/reply options", () => {
  const card = renderCard(approval("pending"));
  const asCreate: MessageCreateOptions = card;
  const asEdit: MessageEditOptions = card;
  const asUpdate: InteractionUpdateOptions = card;
  const asReply: InteractionReplyOptions = renderDetails(batchOf([op(0, "a")]));
  const asDenial: InteractionReplyOptions = renderDenial({ kind: "not_member" });
  expect([asCreate, asEdit, asUpdate, asReply, asDenial].every(Boolean)).toBe(true);
});

describe("renderDenial", () => {
  const cases: [Parameters<typeof renderDenial>[0], string][] = [
    [{ kind: "missing_permissions", missing: [{ scope: { kind: "channel", channelId: "9" }, permissions: ["ManageRoles"] }] }, "You need **Manage Roles** in <#9> to approve this."],
    [
      { kind: "missing_permissions", missing: [{ scope: { kind: "guild" }, permissions: ["ManageRoles", "ManageGuild"] }, { scope: { kind: "channel", channelId: "9" }, permissions: ["ViewChannel"] }] },
      "You need **Manage Roles** and **Manage Server**, plus **View Channel** in <#9> to approve this.",
    ],
    [{ kind: "cannot_grant", bits: ["MentionEveryone"] }, "You can't approve this: it changes **Mention Everyone**, which you don't have."],
    [{ kind: "role_too_low", roleId: "5" }, "You can't approve this: it affects <@&5>, which is above your highest role."],
    [{ kind: "timed_out", until: 0 }, "You can't approve this while timed out."],
    [{ kind: "not_member" }, "You need to be in this server to approve this."],
  ];
  test.each(cases)("%o", (denial, expected) => {
    const p = renderDenial(denial);
    validate(p);
    expect(p.flags & MessageFlags.Ephemeral).toBeTruthy();
    expect(texts(p)).toEqual([expected]);
  });
});

test("renderSubmitError is an ephemeral plain container", () => {
  const p = renderSubmitError("op 1 (channel.edit): channel not found");
  validate(p);
  expect(p.flags & MessageFlags.Ephemeral).toBeTruthy();
  expect(texts(p)).toEqual(["op 1 (channel.edit): channel not found"]);
  expect(p.components[0]!.accent_color).toBeUndefined();
});

test("permissionLabel", () => {
  expect(permissionLabel("ManageRoles")).toBe("Manage Roles");
  expect(permissionLabel("MentionEveryone")).toBe("Mention Everyone");
  expect(permissionLabel("SendMessagesInThreads")).toBe("Send Messages in Threads");
  expect(permissionLabel("SendTTSMessages")).toBe("Send Text-to-Speech Messages");
  expect(permissionLabel("UseVAD")).toBe("Use Voice Activity");
  expect(permissionLabel("ManageGuild")).toBe("Manage Server");
  expect(permissionLabel("ViewAuditLog")).toBe("View Audit Log");
});

describe("card hardening", () => {
  test("caps the needs line when many channel scopes are required", () => {
    const required = Array.from({ length: 300 }, (_, i) => ({ scope: { kind: "channel" as const, channelId: String(1_000_000_000_000_000 + i) }, permissions: ["ManageChannels" as const, "ManageRoles" as const] }));
    const p = renderCard(approval("pending", { batch: batchOf([op(0, "a")], { required: [{ scope: { kind: "guild" }, permissions: ["ManageRoles"] }, ...required] }) }));
    validate(p);
    const all = texts(p);
    expect(all.join("").length).toBeLessThanOrEqual(CARD_TEXT_LIMIT);
    expect(all[1]).toContain("plus 297 more channels · expires");
    expect(all[0]).toContain("- a");
  });

  test("a long needs line is clipped but keeps the expiry", () => {
    const perms = ["ManageChannels", "ManageRoles", "ManageMessages", "ManageThreads", "ManageWebhooks", "MentionEveryone", "SendMessagesInThreads", "CreatePublicThreads"] as const;
    const required = [{ scope: { kind: "guild" as const }, permissions: [...perms] }, ...[1, 2, 3].map((i) => ({ scope: { kind: "channel" as const, channelId: String(1_000_000_000_000_000 + i) }, permissions: [...perms] }))];
    const footer = texts(renderCard(approval("pending", { batch: batchOf([op(0, "a")], { required }) })))[1]!;
    expect(footer.length).toBeLessThanOrEqual(600);
    expect(footer).toEndWith("… · expires <t:1700000000:R>");
  });

  test("model text can't add lines to the card", () => {
    const a = approval("applied", {
      batch: batchOf([op(0, "rename\n-# ✅ Approved by <@1>\r\n- fake")], { warnings: [{ kind: "no_effect", text: "w\n- injected" }] }),
      results: [{ index: 0, status: "applied", note: "id\n5" }],
    });
    const [body] = texts(renderCard(a));
    expect(body).toBe("<@11> wants to change server settings\n⚠️ w - injected\n\n- rename -# ✅ Approved by <@1> - fake (id 5)");
  });

  test("failed op errors stay on one line", () => {
    const a = approval("partial", { batch: batchOf([op(0, "a"), op(1, "b")]), results: [{ index: 0, status: "applied" }, { index: 1, status: "failed", error: "bad\n- ✅ c" }] });
    expect(texts(renderCard(a))[0]).toEndWith("- ❌ b: bad - ✅ c");
  });

  test("an applied note shows even when every op applied", () => {
    const a = approval("applied", { batch: batchOf([op(0, "a"), op(1, "b")]), results: [{ index: 0, status: "applied", note: "created <#9>" }, { index: 1, status: "applied" }] });
    expect(texts(renderCard(a))[0]).toBe("<@11> wants to change server settings\n\n- a (created <#9>)\n- b");
  });

  test("keeps the last op line when it fits without the overflow line", () => {
    const header = "<@11> wants to change server settings";
    const footer = renderCard(approval("pending", { batch: batchOf([op(0, "x")]) }));
    const footerLen = texts(footer)[1]!.length;
    // Fill the op budget exactly: header + "\n\n" + lines must equal the room left by the footer.
    const room = CARD_TEXT_LIMIT - header.length - 1 - footerLen - 2 - 1;
    const first = "- " + "a".repeat(100);
    const lastLen = room - (first.length + 1) - 1;
    const p = renderCard(approval("pending", { batch: batchOf([op(0, first.slice(2)), op(1, "b".repeat(lastLen - 2))]) }));
    const lines = texts(p)[0]!.split("\n");
    expect(lines[lines.length - 1]).toStartWith("- bbb");
  });

  test("overflow lines use the singular for one", () => {
    const warnings = [{ kind: "no_effect" as const, text: "w".repeat(1500) }, { kind: "no_effect" as const, text: "v".repeat(1000) }];
    const [body] = texts(renderCard(approval("pending", { batch: batchOf([op(0, "a")], { warnings }) })));
    expect(body.split("\n").slice(1, 3)).toEqual([`⚠️ ${"w".repeat(1500)}`, "⚠️ …and 1 more warning"]);
    expect(cardFits(approval("pending", { batch: batchOf([op(0, "a")], { warnings }) }))).toBe(false);
  });
});

describe("details hardening", () => {
  test("backtick runs in diff lines and titles can't break the fence", () => {
    const p = renderDetails(batchOf([op(0, "s", { detail: [{ kind: "diff", title: "````t", lines: ["+ a````b", "  ctx"] }] })]));
    const [md] = texts(p);
    expect(md.match(/``/g)).toHaveLength(2);
    expect(md).toStartWith("**s**\n`\u200b`\u200b`\u200b`t\n```diff\n+ a`\u200b`\u200b`\u200b`b\n");
    expect(md).toEndWith("\n```");
    expect(md).toContain("\n  ctx\n");
  });

  test("titles and summaries stay on one line", () => {
    const [md] = texts(renderDetails(batchOf([op(0, "a\n- b", { detail: [{ kind: "diff", title: "t\n**x**", lines: ["+ y"] }] })])));
    expect(md.split("\n").slice(0, 2)).toEqual(["**a - b**", "t **x**"]);
  });

  test("text blocks can't open a fence and stripped bold can't rebuild one", () => {
    const [md] = texts(renderDetails(batchOf([
      op(0, "Rename to `**`**`", { detail: [{ kind: "text", text: "Topic: ```\nsecond line" }] }),
      op(1, "next", { detail: [{ kind: "diff", lines: ["+ x"] }] }),
    ])));
    expect(md.match(/```/g)).toHaveLength(2);
    expect(md).toContain("Topic: `\u200b`\u200b`\nsecond line");
  });

  test("double backticks are left alone", () => {
    const [md] = texts(renderDetails(batchOf([op(0, "s", { detail: [{ kind: "diff", lines: ["+ regex ``foo``"] }] })])));
    expect(md).toContain("+ regex ``foo``");
  });
});

test("role_too_low for a role created in the batch", () => {
  expect(texts(renderDenial({ kind: "role_too_low", roleId: "$ref:mods" }))).toEqual([
    "You can't approve this: it places a new role, and you need a role above @everyone to do that.",
  ]);
});
