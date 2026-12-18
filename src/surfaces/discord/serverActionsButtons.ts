import type { Client, Guild } from "discord.js";
import type { AgentCore, ConversationRef } from "../../core/contracts.ts";
import { serverActionsEnabled } from "../../guildConfig.ts";
import {
  claimApproval,
  expireDueApprovals,
  finishApproval,
  getApproval,
  markInterruptedApprovals,
  rejectApproval,
} from "../../db/pendingApprovals.ts";
import { getLogger } from "../../logger.ts";
import { applyBatch, shortError } from "./actions/apply.ts";
import { checkApprover } from "./actions/approver.ts";
import { cardFits, renderCard, renderDenial, renderDetails, renderSubmitError, type ActionPayload } from "./actions/layout.ts";
import { auditReason } from "./actions/reason.ts";
import { SA_BTN_PREFIX, type ApprovalButtonAction, type ApproverCheck, type ApproverDenial, type OpResult, type PreparedBatch, type StoredApproval } from "./actions/types.ts";

const log = getLogger("surfaces/discord/server-actions");

export const APPROVAL_SWEEP_INTERVAL_MS = 10 * 60 * 1000;

type FinishStatus = "applied" | "partial" | "failed";

/** The slice of a ButtonInteraction the approval flow uses. */
export interface ApprovalInteraction {
  customId: string;
  guildId: string | null;
  channelId: string | null;
  user: { id: string; username: string };
  message: { id: string; edit(p: ActionPayload): Promise<unknown> };
  reply(p: ActionPayload): Promise<unknown>;
  deferUpdate(): Promise<unknown>;
  editReply(p: ActionPayload): Promise<unknown>;
  followUp(p: ActionPayload): Promise<unknown>;
}

export interface ServerActionsButtonDeps {
  getApproval(id: string): StoredApproval | null;
  claimApproval(id: string, decidedBy: string, now: number): StoredApproval | null;
  rejectApproval(id: string, decidedBy: string, now: number): StoredApproval | null;
  finishApproval(id: string, status: FinishStatus, results: OpResult[], now: number): void;
  checkApprover(guild: Guild, userId: string, batch: PreparedBatch): Promise<ApproverCheck>;
  applyBatch(guild: Guild, batch: PreparedBatch, reason: string): Promise<OpResult[]>;
  getGuild(guildId: string): Promise<Guild>;
  /** Never throws: falls back to the id. */
  fetchUsername(userId: string): Promise<string>;
  appendSystemNote(conversation: ConversationRef, text: string): void;
  isEnabled(guildId: string): boolean;
  now(): number;
}

export interface ServerActionsLifecycleDeps {
  expireDueApprovals(now: number): StoredApproval[];
  markInterruptedApprovals(): StoredApproval[];
  /** Re-renders the stored card in its thread. May throw; callers log and continue. */
  editCard(approval: StoredApproval): Promise<void>;
  appendSystemNote(conversation: ConversationRef, text: string): void;
  now(): number;
}

export function defaultServerActionsDeps(client: Client<true>, core: AgentCore): ServerActionsButtonDeps & ServerActionsLifecycleDeps {
  return {
    getApproval: (id) => getApproval(id),
    claimApproval: (id, by, now) => claimApproval(id, by, now),
    rejectApproval: (id, by, now) => rejectApproval(id, by, now),
    finishApproval: (id, status, results, now) => finishApproval(id, status, results, now),
    expireDueApprovals: (now) => expireDueApprovals(now),
    markInterruptedApprovals: () => markInterruptedApprovals(),
    checkApprover,
    applyBatch: (guild, batch, reason) => applyBatch(guild, batch, reason),
    getGuild: (guildId) => client.guilds.fetch(guildId),
    fetchUsername: (userId) => client.users.fetch(userId).then((u) => u.username, () => userId),
    editCard: (approval) => editCardInThread(client, approval),
    appendSystemNote: (conversation, text) => core.appendSystemNote(conversation, text),
    isEnabled: (guildId) => serverActionsEnabled("discord", guildId),
    now: Date.now,
  };
}

async function editCardInThread(client: Client<true>, approval: StoredApproval): Promise<void> {
  if (!approval.messageId) return;
  const channel = await client.channels.fetch(approval.threadId);
  if (!channel?.isTextBased() || channel.isDMBased()) return;
  await channel.messages.edit(approval.messageId, renderCard(approval));
}

// Archived thread, unknown message, unknown channel: the card is gone or frozen, nothing to fix.
const EXPECTED_EDIT_ERRORS = new Set([50083, 10008, 10003]);

function logEditFailure(err: unknown, approval: StoredApproval): void {
  const code = (err as { code?: unknown } | null)?.code;
  const fields = { err, code, approvalId: approval.id, threadId: approval.threadId, status: approval.status };
  if (typeof code === "number" && EXPECTED_EDIT_ERRORS.has(code)) log.debug(fields, "could not edit server-actions card");
  else log.warn(fields, "could not edit server-actions card");
}

function conversationOf(approval: StoredApproval): ConversationRef {
  return { surface: "discord", spaceId: approval.guildId, conversationId: approval.threadId };
}

const NOTE_MAX = 2000;
const NAME_MAX = 64;
const SUMMARY_MAX = 160;
const ERROR_MAX = 240;

/** Neutralises untrusted text interpolated into a system note so it can't open or close a bracketed block or add lines. */
export function noteSafe(value: string, max: number): string {
  const flat = value.replace(/\[/g, "(").replace(/\]/g, ")").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function who(user: { id: string; username: string }): string {
  return `u:${noteSafe(user.id, NAME_MAX)} (${noteSafe(user.username, NAME_MAX)})`;
}

function note(deps: Pick<ServerActionsButtonDeps, "appendSystemNote">, approval: StoredApproval, text: string): void {
  try {
    deps.appendSystemNote(conversationOf(approval), noteSafe(text, NOTE_MAX));
  } catch (err) {
    log.warn({ err, approvalId: approval.id }, "could not append server-actions outcome note");
  }
}

function ephemeral(text: string): ActionPayload {
  return renderSubmitError(text);
}

function parseCustomId(customId: string): { id: string; action: ApprovalButtonAction } | null {
  if (!customId.startsWith(SA_BTN_PREFIX)) return null;
  const parts = customId.slice(SA_BTN_PREFIX.length).split(":");
  if (parts.length !== 2 || !parts[0]) return null;
  const [id, action] = parts as [string, string];
  if (action !== "approve" && action !== "reject" && action !== "details") return null;
  return { id, action };
}

export function finishStatus(results: OpResult[]): FinishStatus {
  const applied = results.filter((r) => r.status === "applied").length;
  if (results.length > 0 && applied === results.length) return "applied";
  return applied === 0 && !results.some((r) => r.status === "partial") ? "failed" : "partial";
}

function plainSummary(summary: string): string {
  return noteSafe(summary.replace(/\*\*/g, ""), SUMMARY_MAX);
}

function opOutcomeLines(batch: PreparedBatch, results: OpResult[]): string[] {
  const byIndex = new Map(results.map((r) => [r.index, r]));
  return batch.ops.map((p) => {
    const label = `op ${p.index + 1} (${plainSummary(p.summary)})`;
    const r = byIndex.get(p.index);
    if (!r) return `${label}: not attempted`;
    switch (r.status) {
      case "applied":
        return `${label}: applied${r.note ? ` (${noteSafe(r.note, ERROR_MAX)})` : ""}`;
      case "failed":
        return `${label}: failed: ${noteSafe(r.error, ERROR_MAX)}`;
      case "drifted":
        return `${label}: not applied, the server changed since it was proposed: ${noteSafe(r.error, ERROR_MAX)}`;
      case "skipped":
        return `${label}: skipped, depends on op ${r.dependsOn + 1}`;
      case "partial":
        return `${label}: partly applied: ${noteSafe(r.error, ERROR_MAX)}${r.createdId ? ` (created id ${r.createdId})` : ""}`;
    }
  });
}

function approvedNote(approval: StoredApproval, approver: { id: string; username: string }, status: FinishStatus, results: OpResult[], storedStatus: string | null): string {
  const outcome = status === "applied" ? "every change was applied" : status === "partial" ? "it was only partly applied" : "nothing was applied";
  const record = storedStatus === status ? "" : ` Its outcome could not be saved; the request record shows ${storedStatus ?? "no row"}.`;
  return `Server-actions request #${approval.id} was approved by ${who(approver)}; ${outcome}. ${opOutcomeLines(approval.batch, results).join("; ")}.${record}`;
}

async function editClickedCard(interaction: ApprovalInteraction, approval: StoredApproval): Promise<void> {
  // The interaction webhook edit is tried first since a plain message edit fails once the thread auto-archives.
  try {
    await interaction.editReply(renderCard(approval));
    return;
  } catch (err) {
    log.debug({ err, approvalId: approval.id }, "interaction edit of approval card failed; trying message edit");
  }
  try {
    await interaction.message.edit(renderCard(approval));
  } catch (err) {
    logEditFailure(err, approval);
  }
}

export async function handleServerActionsButton(interaction: ApprovalInteraction, deps: ServerActionsButtonDeps): Promise<void> {
  try {
    await handleClick(interaction, deps);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    // 10062: the interaction expired before we answered; nothing left to tell the user.
    if (code === 10062) log.debug({ err, customId: interaction.customId }, "server-actions interaction expired");
    else log.warn({ err, code, customId: interaction.customId }, "server-actions button handling failed");
  }
}

const DISABLED_TEXT = "Server actions are turned off for this server, so this request can't be approved.";

async function handleClick(interaction: ApprovalInteraction, deps: ServerActionsButtonDeps): Promise<void> {
  const parsed = parseCustomId(interaction.customId);
  if (!parsed) return;

  const row = deps.getApproval(parsed.id);
  if (!row) {
    await interaction.reply(ephemeral("This request no longer exists."));
    return;
  }
  if (interaction.guildId !== row.guildId || interaction.channelId !== row.threadId || row.messageId === null || interaction.message.id !== row.messageId) {
    log.warn({ approvalId: row.id, guildId: interaction.guildId, channelId: interaction.channelId, messageId: interaction.message.id }, "server-actions button does not match its stored card");
    await interaction.reply(ephemeral("This button doesn't match its request."));
    return;
  }

  if (parsed.action === "details") {
    await interaction.reply(renderDetails(row.batch));
    return;
  }
  if (row.status !== "pending" || row.expiresAt <= deps.now()) {
    await interaction.reply(ephemeral("Already decided or expired."));
    return;
  }
  // Reject and cancel stay available so a card can still be closed after the module is switched off.
  if (parsed.action === "approve" && !deps.isEnabled(row.guildId)) {
    await interaction.reply(ephemeral(DISABLED_TEXT));
    return;
  }
  if (parsed.action === "approve" && !cardFits(row)) {
    await interaction.reply(ephemeral("This request has more changes than its card can show, so it can't be approved. Reject it and ask for smaller batches."));
    return;
  }

  await interaction.deferUpdate();
  try {
    if (parsed.action === "approve") await approve(interaction, row, deps);
    else await reject(interaction, row, deps);
  } catch (err) {
    log.error({ err, approvalId: row.id, action: parsed.action }, "server-actions button failed");
    await interaction.followUp(ephemeral("Something went wrong handling that click. Nothing was changed by this click unless the card says so.")).catch(() => {});
  }
}

async function approve(interaction: ApprovalInteraction, row: StoredApproval, deps: ServerActionsButtonDeps): Promise<void> {
  const approver = { id: interaction.user.id, username: interaction.user.username };
  const guild = await deps.getGuild(row.guildId);
  const check = await deps.checkApprover(guild, approver.id, row.batch);
  if (!check.ok) {
    await interaction.followUp(renderDenial(check.reason));
    return;
  }
  const claimed = deps.claimApproval(row.id, approver.id, deps.now());
  if (!claimed) {
    await interaction.followUp(ephemeral("Already decided or expired."));
    return;
  }
  let requester: { id: string; username: string };
  let recheck: Awaited<ReturnType<ServerActionsButtonDeps["checkApprover"]>>;
  try {
    requester = { id: claimed.requesterId, username: await deps.fetchUsername(claimed.requesterId) };
    // Permissions or the module switch may have changed during the awaits since the click-time check.
    recheck = await deps.checkApprover(guild, approver.id, claimed.batch);
  } catch (err) {
    log.error({ err, approvalId: claimed.id }, "server-actions pre-apply check threw");
    await abortClaimed(interaction, claimed, approver, deps, { error: shortError(err) });
    return;
  }
  if (!recheck.ok) {
    await abortClaimed(interaction, claimed, approver, deps, { denial: recheck.reason });
    return;
  }
  if (!deps.isEnabled(claimed.guildId)) {
    await abortClaimed(interaction, claimed, approver, deps, { disabled: true });
    return;
  }

  let results: OpResult[];
  try {
    results = await deps.applyBatch(guild, claimed.batch, auditReason(claimed.id, requester, approver));
  } catch (err) {
    log.error({ err, approvalId: claimed.id }, "applyBatch threw");
    const error = shortError(err);
    results = claimed.batch.ops.map((p) => ({ index: p.index, status: "failed", error }));
  }
  const status = finishStatus(results);
  const decidedAt = deps.now();
  deps.finishApproval(claimed.id, status, results, decidedAt);
  const stored = deps.getApproval(claimed.id);
  const recorded = stored?.status === status;
  if (recorded) log.info({ approvalId: claimed.id, guildId: claimed.guildId, approverId: approver.id, status }, "server-actions approval applied");
  else log.error({ approvalId: claimed.id, guildId: claimed.guildId, approverId: approver.id, status, storedStatus: stored?.status ?? null, results }, "server-actions outcome was not recorded: the row left 'applying' before it finished");

  // The card shows what actually happened on the server even when the row could not record it.
  const outcome: StoredApproval = { ...(stored ?? claimed), status, results, decidedAt };
  await editClickedCard(interaction, outcome);
  note(deps, outcome, approvedNote(outcome, approver, status, results, stored?.status ?? null));
}

type AbortCause = { denial: ApproverDenial } | { disabled: true } | { error: string };

async function abortClaimed(
  interaction: ApprovalInteraction,
  claimed: StoredApproval,
  approver: { id: string; username: string },
  deps: ServerActionsButtonDeps,
  cause: AbortCause,
): Promise<void> {
  const error =
    "denial" in cause
      ? "not applied: the approver no longer has the needed permissions"
      : "disabled" in cause
        ? "not applied: server actions were turned off"
        : `not applied: ${cause.error}`;
  const results: OpResult[] = claimed.batch.ops.map((p) => ({ index: p.index, status: "failed", error }));
  const decidedAt = deps.now();
  deps.finishApproval(claimed.id, "failed", results, decidedAt);
  const stored = deps.getApproval(claimed.id);
  log.warn({ approvalId: claimed.id, guildId: claimed.guildId, approverId: approver.id, cause: Object.keys(cause)[0] }, "server-actions approval aborted before apply");
  const outcome: StoredApproval = { ...(stored ?? claimed), status: "failed", results, decidedAt };
  note(deps, outcome, approvedNote(outcome, approver, "failed", results, stored?.status ?? null));
  await editClickedCard(interaction, outcome);
  const reply = "denial" in cause ? renderDenial(cause.denial) : "disabled" in cause ? ephemeral(DISABLED_TEXT) : ephemeral(`Not applied: ${cause.error}`);
  await interaction.followUp(reply).catch((err: unknown) => log.warn({ err, approvalId: claimed.id }, "abort follow-up failed"));
}

async function reject(interaction: ApprovalInteraction, row: StoredApproval, deps: ServerActionsButtonDeps): Promise<void> {
  const user = { id: interaction.user.id, username: interaction.user.username };
  const isCancel = user.id === row.requesterId && !row.requesterTainted;
  if (!isCancel) {
    const guild = await deps.getGuild(row.guildId);
    const check = await deps.checkApprover(guild, user.id, row.batch);
    if (!check.ok) {
      await interaction.followUp(renderDenial(check.reason));
      return;
    }
  }

  const rejected = deps.rejectApproval(row.id, user.id, deps.now());
  if (!rejected) {
    await interaction.followUp(ephemeral("Already decided or expired."));
    return;
  }
  log.info({ approvalId: rejected.id, guildId: rejected.guildId, userId: user.id, cancel: isCancel }, "server-actions approval rejected");
  await editClickedCard(interaction, rejected);
  const by = isCancel ? `cancelled by the requester ${who(user)}` : `rejected by ${who(user)}`;
  note(deps, rejected, `Server-actions request #${rejected.id} was ${by}; nothing changed.`);
}

// ── Lifecycle ───────────────────────────────────────────────────────────────

async function editBestEffort(deps: ServerActionsLifecycleDeps, approval: StoredApproval): Promise<void> {
  try {
    await deps.editCard(approval);
  } catch (err) {
    logEditFailure(err, approval);
  }
}

/**
 * Rows left `applying` by a crash or restart: never retried, only flagged. Must run before the client
 * can deliver interactions, or it would clobber an approval this process is applying.
 */
export function markInterruptedAtStartup(deps: Pick<ServerActionsLifecycleDeps, "markInterruptedApprovals">): StoredApproval[] {
  try {
    const rows = deps.markInterruptedApprovals();
    for (const row of rows) log.warn({ approvalId: row.id, guildId: row.guildId }, "server-actions approval interrupted while applying");
    return rows;
  } catch (err) {
    log.error({ err }, "could not mark interrupted server-actions approvals");
    return [];
  }
}

/** Edits the cards and notes the conversations of rows `markInterruptedAtStartup` flagged; needs a ready client. */
export async function announceInterruptedApprovals(deps: ServerActionsLifecycleDeps, rows: StoredApproval[]): Promise<void> {
  for (const row of rows) {
    await editBestEffort(deps, row);
    note(deps, row, `Server-actions request #${row.id} was interrupted by a restart while it was being applied; some of its changes may have been applied. Check the current server state before proposing it again.`);
  }
}

export async function sweepExpiredApprovals(deps: ServerActionsLifecycleDeps): Promise<number> {
  let rows: StoredApproval[];
  try {
    rows = deps.expireDueApprovals(deps.now());
  } catch (err) {
    log.error({ err }, "could not expire server-actions approvals");
    return 0;
  }
  for (const row of rows) {
    await editBestEffort(deps, row);
    note(deps, row, `Server-actions request #${row.id} expired without a decision; nothing changed.`);
  }
  if (rows.length > 0) log.info({ count: rows.length }, "expired server-actions approvals");
  return rows.length;
}
