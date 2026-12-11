import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  FileBuilder,
  MessageFlags,
  TextDisplayBuilder,
  type APIContainerComponent,
} from "discord.js";
import { isRef } from "../../../core/tools/serverActions/ops.ts";
import { joinNatural, permissionLabel } from "./labels.ts";
import {
  SA_BTN_PREFIX,
  type ApprovalButtonAction,
  type ApprovalStatus,
  type ApproverDenial,
  type OpResult,
  type PreparedBatch,
  type RequiredPermission,
  type StoredApproval,
} from "./types.ts";

export const CARD_TEXT_LIMIT = 4000;
export const DETAILS_INLINE_LIMIT = 3500;
const DETAILS_FILE_NAME = "changes.md";
const FOOTER_LIMIT = 600;
const FOOTER_CHANNEL_SCOPES = 3;

export interface ActionPayload {
  components: APIContainerComponent[];
  flags: number;
  allowedMentions: { parse: [] };
  files?: AttachmentBuilder[];
}

const ACCENT = {
  pending: 0xf0b232,
  applied: 0x23a55a,
  partial: 0xe67e22,
  failed: 0xda373c,
  neutral: 0x80848e,
} as const;

function payload(container: ContainerBuilder, ephemeral: boolean, files?: AttachmentBuilder[]): ActionPayload {
  const flags = MessageFlags.IsComponentsV2 | (ephemeral ? MessageFlags.Ephemeral : 0);
  return { components: [container.toJSON()], flags, allowedMentions: { parse: [] }, ...(files ? { files } : {}) };
}

function text(content: string): TextDisplayBuilder {
  return new TextDisplayBuilder({ content });
}

function ts(ms: number): number {
  return Math.floor(ms / 1000);
}

function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  return max <= 0 ? "" : `${s.slice(0, max - 1)}…`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Breaks runs of 3+ backticks so text can't open or close a code fence. */
function escapeFence(s: string): string {
  return s.replace(/`{3,}/g, (run) => [...run].join("\u200b"));
}

/** Model-influenced text that must stay on its own line (no fake bullets or status lines). */
function inline(s: string): string {
  return escapeFence(s.replace(/[ \t]*[\r\n\u2028\u2029]+\s*/g, " "));
}

function scopeText(req: RequiredPermission, bold: boolean): string {
  const perms = joinNatural(req.permissions.map((p) => (bold ? `**${permissionLabel(p)}**` : permissionLabel(p))));
  return req.scope.kind === "channel" ? `${perms} in <#${req.scope.channelId}>` : perms;
}

function requiredText(required: RequiredPermission[], bold = false, maxChannels = Infinity): string {
  const nonEmpty = required.filter((r) => r.permissions.length);
  const guild = nonEmpty.filter((r) => r.scope.kind === "guild");
  const channels = nonEmpty.filter((r) => r.scope.kind === "channel");
  const shown = [...guild, ...channels.slice(0, maxChannels)].map((r) => scopeText(r, bold));
  const hidden = channels.length - Math.min(channels.length, maxChannels);
  if (hidden > 0) shown.push(plural(hidden, "more channel"));
  return shown.join(", plus ");
}

function accentFor(status: ApprovalStatus, results: OpResult[] | null): number {
  switch (status) {
    case "pending":
    case "applying":
      return ACCENT.pending;
    case "applied":
      return ACCENT.applied;
    case "partial":
      return ACCENT.partial;
    case "failed":
      return results?.some((r) => r.status === "drifted" || r.status === "applied" || r.status === "partial") ? ACCENT.partial : ACCENT.failed;
    case "interrupted":
      return ACCENT.failed;
    case "rejected":
    case "expired":
      return ACCENT.neutral;
  }
}

function footerFor(a: StoredApproval): string {
  const by = a.decidedBy ? `<@${a.decidedBy}>` : "a moderator";
  const anyApplied = a.results?.some((r) => r.status === "applied" || r.status === "partial") ?? false;
  switch (a.status) {
    case "pending": {
      const needs = clip(requiredText(a.batch.required, false, FOOTER_CHANNEL_SCOPES), FOOTER_LIMIT - 60);
      const expires = `<t:${ts(a.expiresAt)}:R>`;
      return needs ? `Needs ${needs} · expires ${expires}` : `Expires ${expires}`;
    }
    case "applying":
      return `Applying… · approved by ${by}`;
    case "applied":
      return a.decidedAt ? `✅ Approved by ${by} <t:${ts(a.decidedAt)}:R>` : `✅ Approved by ${by}`;
    case "partial":
      return `⚠️ Partly applied · approved by ${by}. Ask the agent to retry the rest.`;
    case "failed":
      return anyApplied
        ? `⚠️ Partly applied · approved by ${by}. Ask the agent to retry the rest.`
        : `❌ Failed · approved by ${by}. Nothing was changed.`;
    case "rejected":
      return `Rejected by ${by} · nothing changed`;
    case "expired":
      return "Expired · nothing changed";
    case "interrupted":
      return "⚠️ Interrupted while applying. Check the server before asking again.";
  }
}

function opLine(rawSummary: string, result: OpResult | undefined, prefixed: boolean): string {
  const summary = inline(rawSummary);
  const note = result?.status === "applied" && result.note ? ` (${inline(result.note)})` : "";
  if (!prefixed || !result) return `- ${summary}${note}`;
  switch (result.status) {
    case "applied":
      return `- ✅ ${summary}${note}`;
    case "failed":
      return `- ❌ ${summary}: ${inline(result.error)}`;
    case "skipped":
      return `- ⏭️ ${summary}`;
    case "drifted":
      return `- ⚠️ ${summary}: changed since this was proposed`;
    case "partial":
      return `- ⚠️ ${summary}: partly applied: ${inline(result.error)}`;
  }
}

function button(id: string, action: ApprovalButtonAction, label: string, style: ButtonStyle): ButtonBuilder {
  return new ButtonBuilder().setCustomId(`${SA_BTN_PREFIX}${id}:${action}`).setLabel(label).setStyle(style);
}

function linesLength(lines: string[]): number {
  return lines.reduce((n, l) => n + l.length + 1, 0);
}

/** Fits `lines` under `budget` chars (joined by "\n"), replacing the overflow with one "…and N more" line. */
function fitLines(lines: string[], budget: number, more: (n: number) => string): string[] {
  if (linesLength(lines) <= budget) return lines;
  const kept: string[] = [];
  let used = 0;
  for (const [i, line] of lines.entries()) {
    const remaining = lines.length - i - 1;
    const tail = remaining ? more(remaining).length + 1 : 0;
    if (used + line.length + 1 + tail > budget) {
      kept.push(more(lines.length - i));
      return kept;
    }
    kept.push(line);
    used += line.length + 1;
  }
  return kept;
}

interface CardText {
  body: string;
  footer: string;
  /** False when any op line or warning had to be left off the card. */
  complete: boolean;
}

function cardText(approval: StoredApproval): CardText {
  const { batch, results } = approval;
  const header = `<@${approval.requesterId}> wants to change server settings${approval.requesterTainted ? " (in a multi-user thread)" : ""}`;
  const warnings = [...new Set(batch.warnings.map((w) => `⚠️ ${inline(w.text)}`))];
  const footer = clip(`-# ${footerFor(approval)}`, FOOTER_LIMIT);

  const byIndex = new Map((results ?? []).map((r) => [r.index, r]));
  const prefixed = !!results && results.some((r) => r.status !== "applied");
  const opLines = batch.ops.map((p) => opLine(p.summary, byIndex.get(p.index), prefixed));

  // Header, footer and the separators between the body and footer always fit.
  const fixed = header.length + 1 + footer.length + 2;
  const warnBudget = Math.max(0, Math.floor((CARD_TEXT_LIMIT - fixed) / 2));
  const warnLines = fitLines(warnings, warnBudget, (n) => `⚠️ …and ${plural(n, "more warning")}`);
  const opBudget = CARD_TEXT_LIMIT - fixed - linesLength(warnLines) - 1;
  const fittedOps = fitLines(opLines, opBudget, (n) => `- …and ${n} more (see Details)`);

  const full = [header, ...warnLines, "", ...fittedOps].join("\n");
  const body = clip(full, CARD_TEXT_LIMIT - footer.length);
  const complete = linesLength(warnings) <= warnBudget && linesLength(opLines) <= opBudget && body === full;
  return { body, footer, complete };
}

/** True when the pending card for `approval` shows every op line and warning. */
export function cardFits(approval: StoredApproval): boolean {
  return cardText(approval).complete;
}

export function renderCard(approval: StoredApproval): ActionPayload {
  const { status, results } = approval;
  const { body, footer, complete } = cardText(approval);
  const container = new ContainerBuilder()
    .setAccentColor(accentFor(status, results))
    .addTextDisplayComponents(text(body), text(footer));

  if (status === "pending") {
    // A card that hides ops can't be approved: the approver must see everything first.
    const approve = complete ? [button(approval.id, "approve", "Approve", ButtonStyle.Success)] : [];
    container.addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        ...approve,
        button(approval.id, "reject", "Reject", ButtonStyle.Danger),
        button(approval.id, "details", "Details", ButtonStyle.Secondary),
      ),
    );
  }
  return payload(container, false);
}

function detailsMarkdown(batch: PreparedBatch): string {
  return batch.ops
    .map((p) => {
      const parts = [`**${inline(p.summary.replace(/\*\*/g, ""))}**`];
      for (const block of p.detail) {
        if (block.kind === "text") parts.push(escapeFence(block.text));
        else parts.push(`${block.title ? `${inline(block.title)}\n` : ""}\`\`\`diff\n${block.lines.map(inline).join("\n")}\n\`\`\``);
      }
      return parts.join("\n");
    })
    .join("\n\n");
}

export function renderDetails(batch: PreparedBatch): ActionPayload {
  const md = detailsMarkdown(batch);
  if (md.length <= DETAILS_INLINE_LIMIT) {
    return payload(new ContainerBuilder().addTextDisplayComponents(text(md || "No changes.")), true);
  }
  const intro = `The full list of changes is attached as \`${DETAILS_FILE_NAME}\`.`;
  const lines = fitLines(
    batch.ops.map((p) => `- ${inline(p.summary)}`),
    DETAILS_INLINE_LIMIT - intro.length - 2,
    (n) => `- …and ${n} more`,
  );
  const container = new ContainerBuilder()
    .addTextDisplayComponents(text(clip([intro, "", ...lines].join("\n"), DETAILS_INLINE_LIMIT)))
    .addFileComponents(new FileBuilder().setURL(`attachment://${DETAILS_FILE_NAME}`));
  const file = new AttachmentBuilder(Buffer.from(md, "utf8"), { name: DETAILS_FILE_NAME });
  return payload(container, true, [file]);
}

function denialText(denial: ApproverDenial): string {
  switch (denial.kind) {
    case "missing_permissions":
      return `You need ${requiredText(denial.missing, true)} to approve this.`;
    case "cannot_grant":
      return `You can't approve this: it changes ${joinNatural(denial.bits.map((b) => `**${permissionLabel(b)}**`))}, which you don't have.`;
    case "role_too_low":
      return isRef(denial.roleId)
        ? "You can't approve this: it places a new role, and you need a role above @everyone to do that."
        : `You can't approve this: it affects <@&${denial.roleId}>, which is above your highest role.`;
    case "timed_out":
      return "You can't approve this while timed out.";
    case "not_member":
      return "You need to be in this server to approve this.";
  }
}

export function renderDenial(denial: ApproverDenial): ActionPayload {
  return payload(new ContainerBuilder().addTextDisplayComponents(text(clip(denialText(denial), CARD_TEXT_LIMIT))), true);
}

export function renderSubmitError(message: string): ActionPayload {
  return payload(new ContainerBuilder().addTextDisplayComponents(text(clip(message || "Something went wrong.", CARD_TEXT_LIMIT))), true);
}
