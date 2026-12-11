import {
  AutoModerationActionType,
  AutoModerationRuleEventType,
  AutoModerationRuleKeywordPresetType,
  AutoModerationRuleTriggerType,
  ChannelType,
  PermissionFlagsBits,
  type AutoModerationActionOptions,
  type AutoModerationRule,
  type AutoModerationRuleEditOptions,
  type AutoModerationTriggerMetadataOptions,
  type GuildMember,
} from "discord.js";
import {
  REF_PREFIX,
  isRef,
  type AutomodActionSpec,
  type AutomodCreateOp,
  type AutomodEditOp,
  type AutomodPreset,
  type AutomodTrigger,
  type EntityRef,
  type PermissionFlag,
} from "../../../../core/tools/serverActions/ops.ts";
import {
  DriftError,
  type ApplyContext,
  type ApplyOutcome,
  type DetailBlock,
  type OpHandler,
  type PrepareContext,
  type PreparedOp,
  type Warning,
} from "../types.ts";

// Discord limits: https://discord.com/developers/docs/resources/auto-moderation
export const AUTOMOD_LIMITS = {
  keywords: 1000,
  keywordLength: 60,
  regex: 10,
  regexLength: 260,
  allow: 100,
  allowPreset: 1000,
  allowLength: 60,
  exemptRoles: 20,
  exemptChannels: 50,
  timeoutSeconds: 2419200,
  customMessageLength: 150,
  mentionLimit: 50,
} as const;

const RULES_PER_TRIGGER: Record<AutomodTrigger, number> = {
  keyword: 6,
  spam: 1,
  keyword_preset: 1,
  mention_spam: 1,
  member_profile: 1,
};

const TRIGGER_TYPE: Record<AutomodTrigger, AutoModerationRuleTriggerType> = {
  keyword: AutoModerationRuleTriggerType.Keyword,
  spam: AutoModerationRuleTriggerType.Spam,
  keyword_preset: AutoModerationRuleTriggerType.KeywordPreset,
  mention_spam: AutoModerationRuleTriggerType.MentionSpam,
  member_profile: AutoModerationRuleTriggerType.MemberProfile,
};

const PRESET_TYPE: Record<AutomodPreset, AutoModerationRuleKeywordPresetType> = {
  profanity: AutoModerationRuleKeywordPresetType.Profanity,
  sexual_content: AutoModerationRuleKeywordPresetType.SexualContent,
  slurs: AutoModerationRuleKeywordPresetType.Slurs,
};

const ACTION_TYPE: Record<AutomodActionSpec["type"], AutoModerationActionType> = {
  block_message: AutoModerationActionType.BlockMessage,
  send_alert_message: AutoModerationActionType.SendAlertMessage,
  timeout: AutoModerationActionType.Timeout,
  block_member_interaction: AutoModerationActionType.BlockMemberInteraction,
};

// Discord only accepts TIMEOUT on KEYWORD and MENTION_SPAM rules.
const TIMEOUT_TRIGGERS: readonly AutomodTrigger[] = ["keyword", "mention_spam"];
const KEYWORD_TRIGGERS: readonly AutomodTrigger[] = ["keyword", "member_profile"];
const ALLOW_TRIGGERS: readonly AutomodTrigger[] = ["keyword", "keyword_preset", "member_profile"];

function triggerName(type: AutoModerationRuleTriggerType): AutomodTrigger {
  const entry = Object.entries(TRIGGER_TYPE).find(([, v]) => v === type);
  if (!entry) throw new Error(`unsupported automod trigger type ${type}`);
  return entry[0] as AutomodTrigger;
}

function actionName(type: AutoModerationActionType): AutomodActionSpec["type"] {
  const entry = Object.entries(ACTION_TYPE).find(([, v]) => v === type);
  if (!entry) throw new Error(`unsupported automod action type ${type}`);
  return entry[0] as AutomodActionSpec["type"];
}

// ── Formatting ───────────────────────────────────────────────────────────────

/** Keeps model-supplied text from breaking out of inline code or a code block. */
function safe(text: string): string {
  return text.replace(/`/g, "ˋ");
}

function code(text: string): string {
  return `\`${safe(text)}\``;
}

function inlineList(items: string[], max = 5): string {
  const shown = items.slice(0, max).map(code).join(" ");
  return items.length > max ? `${shown} +${items.length - max} more` : shown;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function formatDuration(seconds: number): string {
  if (seconds % 86400 === 0) return `${seconds / 86400}d`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

const sortKey = (k: string) => k.replace(/^\*+/, "").replace(/\*+$/, "").toLowerCase();

export function neighborDiff(before: string[], added: string[], removed: string[], caseInsensitive: boolean, context = 2): string[] {
  const norm = (s: string) => (caseInsensitive ? s.toLowerCase() : s);
  const removedSet = new Set(removed.map(norm));
  const entries: { text: string; mark: "+" | "-" | " " }[] = [
    ...before.map((text) => ({ text, mark: removedSet.has(norm(text)) ? ("-" as const) : (" " as const) })),
    ...added.map((text) => ({ text, mark: "+" as const })),
  ];
  entries.sort((a, b) => sortKey(a.text).localeCompare(sortKey(b.text)));
  const changed = entries.flatMap((e, i) => (e.mark === " " ? [] : [i]));
  const keep = new Set<number>();
  for (const i of changed) {
    for (let j = Math.max(0, i - context); j <= Math.min(entries.length - 1, i + context); j++) keep.add(j);
  }
  const lines: string[] = [];
  let last = -1;
  for (let i = 0; i < entries.length; i++) {
    if (!keep.has(i)) continue;
    if (i !== last + 1) lines.push("  ...");
    const e = entries[i];
    lines.push(`${e.mark === " " ? " " : e.mark} ${safe(e.text)}`);
    last = i;
  }
  if (last !== -1 && last < entries.length - 1) lines.push("  ...");
  return lines;
}

// ── Shared validation ────────────────────────────────────────────────────────

interface NormAction {
  type: AutomodActionSpec["type"];
  channelId: string | null;
  durationSeconds: number | null;
  customMessage: string | null;
}

function normalizeLiveActions(rule: AutoModerationRule): NormAction[] {
  return rule.actions.map((a) => ({
    type: actionName(a.type),
    channelId: a.metadata.channelId ?? null,
    durationSeconds: a.metadata.durationSeconds ?? null,
    customMessage: a.metadata.customMessage || null,
  }));
}

function normalizeSpecActions(actions: AutomodActionSpec[], resolveChannel: (ref: string) => string): NormAction[] {
  return actions.map((a) => ({
    type: a.type,
    channelId: a.type === "send_alert_message" ? resolveChannel(a.channel) : null,
    durationSeconds: a.type === "timeout" ? a.durationSeconds : null,
    customMessage: a.type === "block_message" ? a.customMessage || null : null,
  }));
}

function sameActions(a: NormAction[], b: NormAction[]): boolean {
  const key = (list: NormAction[]) => list.map((x) => JSON.stringify([x.type, x.channelId, x.durationSeconds, x.customMessage])).sort();
  return sameJson(key(a), key(b));
}

function sortedIds(ids: Iterable<string>): string[] {
  return [...ids].sort();
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function refName(ref: string): string {
  return ref.slice(REF_PREFIX.length);
}

function checkChannelRef(ctx: PrepareContext, ref: EntityRef, what: string, textOnly: boolean): string | null {
  if (isRef(ref)) {
    const info = ctx.refs.get(refName(ref));
    if (!info || info.entity !== "channel") return `${what}: ${ref} is not a channel created earlier in this batch`;
    if (textOnly && info.isCategory) return `${what}: ${ref} is a category, not a text channel`;
    return null;
  }
  const channel = ctx.guild.channels.cache.get(ref);
  if (!channel) return `${what}: channel ${ref} not found`;
  if (textOnly && channel.type !== ChannelType.GuildText) return `${what}: <#${ref}> must be a text channel`;
  return null;
}

function checkRoleRef(ctx: PrepareContext, ref: EntityRef, what: string): string | null {
  if (isRef(ref)) {
    const info = ctx.refs.get(refName(ref));
    if (!info || info.entity !== "role") return `${what}: ${ref} is not a role created earlier in this batch`;
    return null;
  }
  if (!ctx.guild.roles.cache.has(ref)) return `${what}: role ${ref} not found`;
  return null;
}

const hasNewline = (s: string) => /[\r\n]/.test(s);

function checkName(name: string): string | null {
  if (!name.trim()) return "automod rule name must not be empty";
  if (hasNewline(name)) return "automod rule name must not contain line breaks";
  return null;
}

function checkActions(ctx: PrepareContext, trigger: AutomodTrigger, actions: AutomodActionSpec[]): string | null {
  if (actions.length === 0) return "an automod rule needs at least one action";
  for (const a of actions) {
    if (a.type === "timeout") {
      if (!TIMEOUT_TRIGGERS.includes(trigger)) return `timeout actions are only allowed on keyword and mention_spam rules, not ${trigger}`;
      if (!Number.isInteger(a.durationSeconds) || a.durationSeconds < 1 || a.durationSeconds > AUTOMOD_LIMITS.timeoutSeconds) {
        return `timeout duration must be 1–${AUTOMOD_LIMITS.timeoutSeconds} seconds (4 weeks)`;
      }
    } else if (a.type === "block_message") {
      if (a.customMessage !== undefined && a.customMessage.length > AUTOMOD_LIMITS.customMessageLength) {
        return `block_message customMessage is limited to ${AUTOMOD_LIMITS.customMessageLength} characters`;
      }
      if (a.customMessage !== undefined && hasNewline(a.customMessage)) return "block_message customMessage must not contain line breaks";
    } else if (a.type === "send_alert_message") {
      const err = checkChannelRef(ctx, a.channel, "send_alert_message channel", true);
      if (err) return err;
    }
  }
  return null;
}

function checkNoNewlines(list: readonly string[] | undefined, what: string): string | null {
  return list?.some(hasNewline) ? `${what}: entries must not contain line breaks` : null;
}

function checkEntries(list: string[], max: number, maxLen: number, what: string): string | null {
  if (list.length > max) return `${what}: ${list.length} entries exceeds Discord's limit of ${max}`;
  const long = list.find((k) => k.length > maxLen);
  if (long !== undefined) return `${what}: ${code(long)} is longer than ${maxLen} characters`;
  if (list.some((k) => k.trim() === "")) return `${what}: entries must not be empty`;
  return null;
}

function neededPermissions(actions: readonly { type: AutomodActionSpec["type"] }[]): PermissionFlag[] {
  return actions.some((a) => a.type === "timeout") ? ["ManageGuild", "ModerateMembers"] : ["ManageGuild"];
}

function missingBotPermissions(me: GuildMember, flags: PermissionFlag[]): PermissionFlag[] {
  return flags.filter((f) => !me.permissions.has(PermissionFlagsBits[f]));
}

function assertBotPermissions(me: GuildMember, flags: PermissionFlag[]): void {
  const missing = missingBotPermissions(me, flags);
  if (missing.length > 0) throw new Error(`bot is missing ${missing.join(", ")}`);
}

function toActionOptions(actions: AutomodActionSpec[], resolve: (ref: string) => string): AutoModerationActionOptions[] {
  return actions.map((a) => {
    switch (a.type) {
      case "block_message":
        return { type: ACTION_TYPE.block_message, metadata: a.customMessage ? { customMessage: a.customMessage } : undefined };
      case "send_alert_message":
        return { type: ACTION_TYPE.send_alert_message, metadata: { channel: resolve(a.channel) } };
      case "timeout":
        return { type: ACTION_TYPE.timeout, metadata: { durationSeconds: a.durationSeconds } };
      case "block_member_interaction":
        return { type: ACTION_TYPE.block_member_interaction };
    }
  });
}

function describeSpecAction(ctx: PrepareContext, a: AutomodActionSpec): string {
  switch (a.type) {
    case "block_message":
      return a.customMessage ? `blocks messages ("${safe(a.customMessage)}")` : "blocks messages";
    case "send_alert_message":
      return `alerts ${ctx.label(a.channel, "channel")}`;
    case "timeout":
      return `times out ${formatDuration(a.durationSeconds)}`;
    case "block_member_interaction":
      return "blocks member interaction";
  }
}

function describeNormAction(a: NormAction): string {
  switch (a.type) {
    case "block_message":
      return a.customMessage ? `blocks messages ("${safe(a.customMessage)}")` : "blocks messages";
    case "send_alert_message":
      return `alerts <#${a.channelId}>`;
    case "timeout":
      return `times out ${formatDuration(a.durationSeconds ?? 0)}`;
    case "block_member_interaction":
      return "blocks member interaction";
  }
}

async function countRules(guild: PrepareContext["guild"], trigger: AutomodTrigger): Promise<number> {
  const rules = await guild.autoModerationRules.fetch();
  return rules.filter((r) => r.triggerType === TRIGGER_TYPE[trigger]).size;
}

// ── List merge (case-insensitive per entry) ──────────────────────────────────

interface MergeResult {
  result: string[];
  added: string[];
  removed: string[];
  alreadyPresent: number;
  alreadyGone: number;
}

export function mergeList(live: readonly string[], add: readonly string[] = [], remove: readonly string[] = [], caseInsensitive = true): MergeResult {
  const norm = (s: string) => (caseInsensitive ? s.toLowerCase() : s);
  const removeSet = new Set(remove.map(norm));
  const liveSet = new Set(live.map(norm));
  const removed = live.filter((k) => removeSet.has(norm(k)));
  const alreadyGone = [...removeSet].filter((k) => !liveSet.has(k)).length;
  const result = live.filter((k) => !removeSet.has(norm(k)));
  const resultSet = new Set(result.map(norm));
  const added: string[] = [];
  let alreadyPresent = 0;
  for (const k of add) {
    const n = norm(k);
    if (liveSet.has(n) && !removeSet.has(n)) {
      alreadyPresent++;
      continue;
    }
    if (resultSet.has(n)) continue;
    resultSet.add(n);
    result.push(k);
    added.push(k);
  }
  return { result, added, removed, alreadyPresent, alreadyGone };
}

// ── automod.create ───────────────────────────────────────────────────────────

function triggerPhrase(op: AutomodCreateOp): string {
  const kw = op.keywords?.length ?? 0;
  const rx = op.regex?.length ?? 0;
  const patterns = [kw ? plural(kw, "keyword", "keywords") : "", rx ? plural(rx, "regex pattern", "regex patterns") : ""].filter(Boolean).join(" and ");
  switch (op.trigger) {
    case "keyword":
      return `with ${patterns}`;
    case "member_profile":
      return `on member profiles with ${patterns}`;
    case "spam":
      return "for suspected spam";
    case "keyword_preset":
      return `for ${(op.presets ?? []).join(", ").replace(/_/g, " ")} presets`;
    case "mention_spam":
      return `over ${plural(op.mentionLimit ?? 0, "mention", "mentions")}`;
  }
}

function validateCreate(ctx: PrepareContext, op: AutomodCreateOp): string | null {
  const nameErr = checkName(op.name);
  if (nameErr) return nameErr;
  if (!(op.trigger in TRIGGER_TYPE)) return `unknown automod trigger ${op.trigger}`;
  const t = op.trigger;
  if ((op.keywords?.length || op.regex?.length) && !KEYWORD_TRIGGERS.includes(t)) return `keywords/regex only apply to keyword and member_profile rules, not ${t}`;
  if (op.allow?.length && !ALLOW_TRIGGERS.includes(t)) return `allow lists only apply to keyword, keyword_preset and member_profile rules, not ${t}`;
  if (op.presets?.length && t !== "keyword_preset") return `presets only apply to keyword_preset rules, not ${t}`;
  if (op.mentionLimit !== undefined && t !== "mention_spam") return `mentionLimit only applies to mention_spam rules, not ${t}`;
  if (KEYWORD_TRIGGERS.includes(t) && !op.keywords?.length && !op.regex?.length) return `a ${t} rule needs at least one keyword or regex pattern`;
  if (t === "keyword_preset" && !op.presets?.length) return "a keyword_preset rule needs at least one preset";
  if (t === "mention_spam" && op.mentionLimit === undefined) return `a mention_spam rule needs mentionLimit (1–${AUTOMOD_LIMITS.mentionLimit})`;
  if (op.presets?.some((p) => !(p in PRESET_TYPE))) return `unknown preset; use ${Object.keys(PRESET_TYPE).join(", ")}`;
  if (op.presets && new Set(op.presets).size !== op.presets.length) return "presets must not repeat";
  if (op.mentionLimit !== undefined && (!Number.isInteger(op.mentionLimit) || op.mentionLimit < 1 || op.mentionLimit > AUTOMOD_LIMITS.mentionLimit)) {
    return `mentionLimit must be 1–${AUTOMOD_LIMITS.mentionLimit}`;
  }
  const newlineErr = checkNoNewlines(op.keywords, "keywords") ?? checkNoNewlines(op.regex, "regex") ?? checkNoNewlines(op.allow, "allow list");
  if (newlineErr) return newlineErr;
  const keywords = mergeList([], op.keywords).result;
  const allowMax = t === "keyword_preset" ? AUTOMOD_LIMITS.allowPreset : AUTOMOD_LIMITS.allow;
  const listErr =
    checkEntries(keywords, AUTOMOD_LIMITS.keywords, AUTOMOD_LIMITS.keywordLength, "keywords") ??
    checkEntries(op.regex ?? [], AUTOMOD_LIMITS.regex, AUTOMOD_LIMITS.regexLength, "regex") ??
    checkEntries(op.allow ?? [], allowMax, AUTOMOD_LIMITS.allowLength, "allow list");
  if (listErr) return listErr;
  const actionErr = checkActions(ctx, t, op.actions);
  if (actionErr) return actionErr;
  return checkExempt(ctx, op.exemptRoles ?? [], op.exemptChannels ?? []);
}

function checkExempt(ctx: PrepareContext, roles: EntityRef[], channels: EntityRef[]): string | null {
  if (roles.length > AUTOMOD_LIMITS.exemptRoles) return `exempt roles: ${roles.length} exceeds Discord's limit of ${AUTOMOD_LIMITS.exemptRoles}`;
  if (channels.length > AUTOMOD_LIMITS.exemptChannels) return `exempt channels: ${channels.length} exceeds Discord's limit of ${AUTOMOD_LIMITS.exemptChannels}`;
  for (const r of roles) {
    const err = checkRoleRef(ctx, r, "exempt role");
    if (err) return err;
  }
  for (const c of channels) {
    const err = checkChannelRef(ctx, c, "exempt channel", false);
    if (err) return err;
  }
  return null;
}

const createHandler: OpHandler<"automod.create"> = {
  kinds: ["automod.create"],

  async prepare(ctx, op, index) {
    const err = validateCreate(ctx, op);
    if (err) return { error: err };
    const permissions = neededPermissions(op.actions);
    const missing = missingBotPermissions(ctx.me, permissions);
    if (missing.length > 0) return { error: `I'm missing ${missing.join(", ")} needed to create automod rules` };
    const existing = await countRules(ctx.guild, op.trigger);
    if (existing >= RULES_PER_TRIGGER[op.trigger]) {
      return { error: `this server already has ${existing} ${op.trigger} automod rule(s); Discord allows ${RULES_PER_TRIGGER[op.trigger]}` };
    }

    const enabled = op.enabled ?? true;
    const actionsDesc = op.actions.map((a) => describeSpecAction(ctx, a)).join(", ");
    const summary = `**Create automod rule** ${safe(op.name)} (${actionsDesc} ${triggerPhrase(op)})${enabled ? "" : ", disabled"}`;

    const detail: DetailBlock[] = [{ kind: "text", text: `Trigger: ${op.trigger.replace(/_/g, " ")}` }];
    const keywords = mergeList([], op.keywords).result;
    if (keywords.length) detail.push({ kind: "diff", title: "Keywords", lines: keywords.map((k) => `+ ${safe(k)}`) });
    if (op.regex?.length) detail.push({ kind: "diff", title: "Regex", lines: op.regex.map((k) => `+ ${safe(k)}`) });
    if (op.allow?.length) detail.push({ kind: "diff", title: "Allow list", lines: op.allow.map((k) => `+ ${safe(k)}`) });
    const lines: string[] = [];
    if (keywords.length) lines.push(`Rule: 0 → ${plural(keywords.length, "keyword", "keywords")}`);
    if (op.presets?.length) lines.push(`Presets: ${op.presets.join(", ")}`);
    if (op.mentionLimit !== undefined) lines.push(`Mention limit: ${op.mentionLimit}`);
    lines.push(`Actions: ${actionsDesc}`);
    if (op.exemptRoles?.length) lines.push(`Exempt roles: ${op.exemptRoles.map((r) => ctx.label(r, "role")).join(", ")}`);
    if (op.exemptChannels?.length) lines.push(`Exempt channels: ${op.exemptChannels.map((c) => ctx.label(c, "channel")).join(", ")}`);
    lines.push(`Enabled: ${enabled ? "yes" : "no"}`);
    detail.push({ kind: "text", text: lines.join("\n") });

    return {
      index,
      op,
      summary,
      detail,
      required: [{ scope: { kind: "guild" }, permissions }],
      toggled: [],
      warnings: [],
      snapshot: null,
    } satisfies Omit<PreparedOp, "dependsOn">;
  },

  async apply(ctx, prepared): Promise<ApplyOutcome> {
    const op = prepared.op as AutomodCreateOp;
    assertBotPermissions(ctx.me, neededPermissions(op.actions));
    const existing = await countRules(ctx.guild, op.trigger);
    if (existing >= RULES_PER_TRIGGER[op.trigger]) {
      throw new DriftError(`the server now has ${existing} ${op.trigger} automod rule(s); Discord allows ${RULES_PER_TRIGGER[op.trigger]}`);
    }
    const triggerMetadata: AutoModerationTriggerMetadataOptions = {};
    if (KEYWORD_TRIGGERS.includes(op.trigger)) {
      triggerMetadata.keywordFilter = mergeList([], op.keywords).result;
      triggerMetadata.regexPatterns = op.regex ?? [];
    }
    if (ALLOW_TRIGGERS.includes(op.trigger)) triggerMetadata.allowList = op.allow ?? [];
    if (op.trigger === "keyword_preset") triggerMetadata.presets = (op.presets ?? []).map((p) => PRESET_TYPE[p]);
    if (op.trigger === "mention_spam") triggerMetadata.mentionTotalLimit = op.mentionLimit;

    const rule = await ctx.guild.autoModerationRules.create({
      name: op.name,
      eventType: op.trigger === "member_profile" ? AutoModerationRuleEventType.MemberUpdate : AutoModerationRuleEventType.MessageSend,
      triggerType: TRIGGER_TYPE[op.trigger],
      triggerMetadata,
      actions: toActionOptions(op.actions, ctx.resolve),
      // Discord creates rules disabled unless told otherwise.
      enabled: op.enabled ?? true,
      exemptRoles: (op.exemptRoles ?? []).map(ctx.resolve),
      exemptChannels: (op.exemptChannels ?? []).map(ctx.resolve),
      reason: ctx.reason,
    });
    return { createdId: rule.id };
  },
};

// ── automod.edit ─────────────────────────────────────────────────────────────

/** The whole rule as reviewed: apply fails as drift if any of it changed, so the deltas shown are the deltas written. */
interface EditSnapshot {
  ruleId: string;
  name: string;
  enabled: boolean;
  actions: NormAction[];
  exemptRoles: string[];
  exemptChannels: string[];
  keywordFilter: string[];
  regexPatterns: string[];
  allowList: string[];
  presets: number[];
}

function ruleState(rule: AutoModerationRule): Omit<EditSnapshot, "ruleId"> {
  return {
    name: rule.name,
    enabled: rule.enabled,
    actions: normalizeLiveActions(rule),
    exemptRoles: sortedIds(rule.exemptRoles.keys()),
    exemptChannels: sortedIds(rule.exemptChannels.keys()),
    keywordFilter: liveList(rule, "keywordFilter"),
    regexPatterns: liveList(rule, "regexPatterns"),
    allowList: liveList(rule, "allowList"),
    presets: [...(rule.triggerMetadata.presets ?? [])],
  };
}

// Discord doesn't promise list order, so compare lists as sets.
function sameField(key: keyof Omit<EditSnapshot, "ruleId">, a: Omit<EditSnapshot, "ruleId">, b: Omit<EditSnapshot, "ruleId">): boolean {
  if (key === "actions") return sameActions(a.actions, b.actions);
  const x = a[key];
  const y = b[key];
  if (Array.isArray(x) && Array.isArray(y)) return sameJson([...x].map(String).sort(), [...y].map(String).sort());
  return sameJson(x, y);
}

const DRIFT_FIELD: Record<keyof Omit<EditSnapshot, "ruleId">, string> = {
  name: "name",
  enabled: "enabled",
  actions: "actions",
  exemptRoles: "exempt roles",
  exemptChannels: "exempt channels",
  keywordFilter: "keywords",
  regexPatterns: "regex",
  allowList: "allow list",
  presets: "presets",
};

function overlap(add: readonly string[] = [], remove: readonly string[] = [], caseInsensitive = false): string[] {
  const norm = (s: string) => (caseInsensitive ? s.toLowerCase() : s);
  const removing = new Set(remove.map(norm));
  return add.filter((v) => removing.has(norm(v)));
}

interface ListPlan {
  field: "keywordFilter" | "regexPatterns" | "allowList";
  label: string;
  noun: [string, string];
  add?: string[];
  remove?: string[];
  caseInsensitive: boolean;
  max: number;
  maxLen: number;
}

function listPlans(op: AutomodEditOp, trigger: AutomodTrigger): ListPlan[] {
  return [
    { field: "keywordFilter", label: "Keywords", noun: ["automod keyword", "automod keywords"], add: op.keywordsAdd, remove: op.keywordsRemove, caseInsensitive: true, max: AUTOMOD_LIMITS.keywords, maxLen: AUTOMOD_LIMITS.keywordLength },
    { field: "regexPatterns", label: "Regex", noun: ["regex pattern", "regex patterns"], add: op.regexAdd, remove: op.regexRemove, caseInsensitive: false, max: AUTOMOD_LIMITS.regex, maxLen: AUTOMOD_LIMITS.regexLength },
    { field: "allowList", label: "Allow list", noun: ["allow-list entry", "allow-list entries"], add: op.allowAdd, remove: op.allowRemove, caseInsensitive: true, max: trigger === "keyword_preset" ? AUTOMOD_LIMITS.allowPreset : AUTOMOD_LIMITS.allow, maxLen: AUTOMOD_LIMITS.allowLength },
  ];
}

const touchesList = (p: ListPlan) => !!(p.add?.length || p.remove?.length);

function liveList(rule: AutoModerationRule, field: ListPlan["field"]): string[] {
  return [...(rule.triggerMetadata[field] ?? [])];
}

const UNKNOWN_GUILD = 10004;

// Discord documents no dedicated JSON error code for a missing automod rule, so any other 404 counts.
function isUnknownRule(err: unknown): boolean {
  const e = err as { status?: unknown; code?: unknown } | undefined;
  return e?.status === 404 && e.code !== UNKNOWN_GUILD;
}

function shortError(err: unknown): string {
  const msg = (err instanceof Error ? err.message : String(err)).split("\n")[0];
  return msg.length > 120 ? `${msg.slice(0, 117)}...` : msg;
}

function mergeSet(live: string[], add: string[], remove: string[]): string[] {
  const removeSet = new Set(remove);
  const out = live.filter((id) => !removeSet.has(id));
  for (const id of add) if (!out.includes(id)) out.push(id);
  return out;
}

function validateEditFields(ctx: PrepareContext, op: AutomodEditOp, trigger: AutomodTrigger): string | null {
  if (op.name !== undefined) {
    const nameErr = checkName(op.name);
    if (nameErr) return nameErr;
  }
  const newlineErr =
    checkNoNewlines([...(op.keywordsAdd ?? []), ...(op.keywordsRemove ?? [])], "keywords") ??
    checkNoNewlines([...(op.regexAdd ?? []), ...(op.regexRemove ?? [])], "regex") ??
    checkNoNewlines([...(op.allowAdd ?? []), ...(op.allowRemove ?? [])], "allow list");
  if (newlineErr) return newlineErr;
  const both: [string, string[]][] = [
    ["keywordsAdd and keywordsRemove", overlap(op.keywordsAdd, op.keywordsRemove, true)],
    ["regexAdd and regexRemove", overlap(op.regexAdd, op.regexRemove)],
    ["allowAdd and allowRemove", overlap(op.allowAdd, op.allowRemove, true)],
    ["exemptRolesAdd and exemptRolesRemove", overlap(op.exemptRolesAdd, op.exemptRolesRemove)],
    ["exemptChannelsAdd and exemptChannelsRemove", overlap(op.exemptChannelsAdd, op.exemptChannelsRemove)],
  ];
  for (const [lists, values] of both) {
    if (values.length) return `${inlineList(values.map(safe))} can't be in both ${lists}`;
  }
  if ((op.keywordsAdd?.length || op.keywordsRemove?.length || op.regexAdd?.length || op.regexRemove?.length) && !KEYWORD_TRIGGERS.includes(trigger)) {
    return `keywords/regex only apply to keyword and member_profile rules; this rule is ${trigger}`;
  }
  if ((op.allowAdd?.length || op.allowRemove?.length) && !ALLOW_TRIGGERS.includes(trigger)) {
    return `allow lists only apply to keyword, keyword_preset and member_profile rules; this rule is ${trigger}`;
  }
  if (op.actions) {
    const err = checkActions(ctx, trigger, op.actions);
    if (err) return err;
  }
  for (const r of [...(op.exemptRolesAdd ?? []), ...(op.exemptRolesRemove ?? [])]) {
    const err = checkRoleRef(ctx, r, "exempt role");
    if (err) return err;
  }
  for (const c of [...(op.exemptChannelsAdd ?? []), ...(op.exemptChannelsRemove ?? [])]) {
    const err = checkChannelRef(ctx, c, "exempt channel", false);
    if (err) return err;
  }
  return null;
}

const editHandler: OpHandler<"automod.edit"> = {
  kinds: ["automod.edit"],

  async prepare(ctx, op, index) {
    if (isRef(op.rule)) return { error: "can't edit an automod rule created in the same batch; put those settings in its automod.create op" };
    let rule: AutoModerationRule;
    try {
      rule = await ctx.guild.autoModerationRules.fetch({ autoModerationRule: op.rule, force: true });
    } catch (err) {
      if (isUnknownRule(err)) return { error: `automod rule ${op.rule} not found` };
      return { error: `couldn't fetch automod rule ${op.rule}: ${shortError(err)}` };
    }
    const trigger = triggerName(rule.triggerType);
    const fieldErr = validateEditFields(ctx, op, trigger);
    if (fieldErr) return { error: fieldErr };

    const liveActions = normalizeLiveActions(rule);
    const permissions = neededPermissions(op.actions ?? liveActions);
    const missing = missingBotPermissions(ctx.me, permissions);
    if (missing.length > 0) return { error: `I'm missing ${missing.join(", ")} needed to edit automod rules` };

    const ruleName = safe(rule.name);
    const clauses: string[] = [];
    const detail: DetailBlock[] = [];
    const textLines: string[] = [];
    let changes = 0;

    for (const plan of listPlans(op, trigger)) {
      if (!touchesList(plan)) continue;
      const before = liveList(rule, plan.field);
      const m = mergeList(before, plan.add, plan.remove, plan.caseInsensitive);
      const err = checkEntries(m.result, plan.max, plan.maxLen, plan.label.toLowerCase());
      if (err) return { error: err };
      if (m.added.length) clauses.push(`**Add ${plural(m.added.length, plan.noun[0], plan.noun[1])}** to ${ruleName}: ${inlineList(m.added)}`);
      if (m.removed.length) clauses.push(`**Remove ${plural(m.removed.length, plan.noun[0], plan.noun[1])}** from ${ruleName}: ${inlineList(m.removed)}`);
      if (m.added.length || m.removed.length) {
        changes++;
        detail.push({ kind: "diff", title: plan.label, lines: neighborDiff(before, m.added, m.removed, plan.caseInsensitive) });
        const unit = plan.field === "keywordFilter" ? "keywords" : plan.noun[1];
        detail.push({ kind: "text", text: `Rule: ${before.length} → ${m.result.length} ${unit}` });
      }
      const already = [m.alreadyPresent ? `${m.alreadyPresent} already present` : "", m.alreadyGone ? `${m.alreadyGone} already absent` : ""].filter(Boolean);
      if (already.length) textLines.push(`${plan.label}: ${already.join(", ")}`);
    }

    const snapshot: EditSnapshot = { ruleId: rule.id, ...ruleState(rule) };
    const others: string[] = [];
    const warnings: Warning[] = [];

    if (op.name !== undefined) {
      if (op.name !== rule.name) {
        changes++;
        others.push(`rename to ${safe(op.name)}`);
        textLines.push(`Name: ${ruleName} → ${safe(op.name)}`);
      }
    }
    if (op.enabled !== undefined) {
      if (op.enabled !== rule.enabled) {
        changes++;
        others.push(op.enabled ? "enable" : "disable");
        textLines.push(`Enabled: ${rule.enabled ? "yes" : "no"} → ${op.enabled ? "yes" : "no"}`);
        if (!op.enabled) warnings.push({ kind: "automod_disabled", text: `AutoMod rule **${ruleName}** will stop enforcing until re-enabled` });
      }
    }
    if (op.actions) {
      const oldDesc = liveActions.map(describeNormAction).join(", ") || "none";
      const newDesc = op.actions.map((a) => describeSpecAction(ctx, a)).join(", ");
      if (!sameActions(liveActions, normalizeSpecActions(op.actions, (ref) => ref))) {
        changes++;
        others.push(`actions: ${newDesc}`);
        textLines.push(`Actions: ${oldDesc} → ${newDesc}`);
      }
    }
    const exempt = [
      { what: "roles", key: "exemptRoles" as const, live: sortedIds(rule.exemptRoles.keys()), add: op.exemptRolesAdd, remove: op.exemptRolesRemove, max: AUTOMOD_LIMITS.exemptRoles, entity: "role" as const },
      { what: "channels", key: "exemptChannels" as const, live: sortedIds(rule.exemptChannels.keys()), add: op.exemptChannelsAdd, remove: op.exemptChannelsRemove, max: AUTOMOD_LIMITS.exemptChannels, entity: "channel" as const },
    ];
    for (const e of exempt) {
      if (!e.add?.length && !e.remove?.length) continue;
      const add = (e.add ?? []).filter((id) => !e.live.includes(id));
      const remove = (e.remove ?? []).filter((id) => e.live.includes(id));
      const after = mergeSet(e.live, add, remove);
      if (after.length > e.max) return { error: `exempt ${e.what}: ${after.length} exceeds Discord's limit of ${e.max}` };
      if (add.length || remove.length) {
        changes++;
        const parts = [...add.map((id) => `+${ctx.label(id, e.entity)}`), ...remove.map((id) => `−${ctx.label(id, e.entity)}`)];
        others.push(`exempt ${e.what} ${parts.join(" ")}`);
        textLines.push(`Exempt ${e.what}: ${parts.join(", ")} (${e.live.length} → ${after.length})`);
      }
    }

    if (changes === 0) warnings.push({ kind: "no_effect", text: `Nothing to change on AutoMod rule **${ruleName}**` });

    let summary: string;
    if (clauses.length) summary = [...clauses, ...(others.length ? [others.join(", ")] : [])].join(" · ");
    else summary = `**Edit automod rule** ${ruleName}: ${others.join(", ") || "no changes"}`;
    if (textLines.length) detail.push({ kind: "text", text: textLines.join("\n") });

    return {
      index,
      op,
      summary,
      detail,
      required: [{ scope: { kind: "guild" }, permissions }],
      toggled: [],
      warnings,
      snapshot,
    } satisfies Omit<PreparedOp, "dependsOn">;
  },

  async apply(ctx, prepared): Promise<ApplyOutcome> {
    const op = prepared.op as AutomodEditOp;
    const snap = prepared.snapshot as EditSnapshot;
    assertBotPermissions(ctx.me, ["ManageGuild"]);
    let rule: AutoModerationRule;
    try {
      rule = await ctx.guild.autoModerationRules.fetch({ autoModerationRule: snap.ruleId, force: true });
    } catch (err) {
      if (isUnknownRule(err)) throw new DriftError("rule was deleted since this was proposed");
      throw err;
    }
    const trigger = triggerName(rule.triggerType);
    const liveActions = normalizeLiveActions(rule);
    assertBotPermissions(ctx.me, neededPermissions(op.actions ?? liveActions));

    const live = ruleState(rule);
    for (const key of Object.keys(DRIFT_FIELD) as (keyof typeof DRIFT_FIELD)[]) {
      if (!sameField(key, live, snap)) throw new DriftError(`rule changed since the card was posted (${DRIFT_FIELD[key]})`);
    }

    const edit: AutoModerationRuleEditOptions = {};
    const notes: string[] = [];
    const plans = listPlans(op, trigger).filter(touchesList);
    if (plans.length) {
      let changed = false;
      const metadata: AutoModerationTriggerMetadataOptions = {};
      if (KEYWORD_TRIGGERS.includes(trigger)) {
        metadata.keywordFilter = liveList(rule, "keywordFilter");
        metadata.regexPatterns = liveList(rule, "regexPatterns");
      }
      if (ALLOW_TRIGGERS.includes(trigger)) metadata.allowList = liveList(rule, "allowList");
      if (trigger === "keyword_preset") metadata.presets = [...rule.triggerMetadata.presets];
      for (const plan of plans) {
        const m = mergeList(liveList(rule, plan.field), plan.add, plan.remove, plan.caseInsensitive);
        const err = checkEntries(m.result, plan.max, plan.maxLen, plan.label.toLowerCase());
        if (err) throw new Error(err);
        metadata[plan.field] = m.result;
        if (m.added.length || m.removed.length) changed = true;
        if (m.alreadyPresent) notes.push(`${m.alreadyPresent} already present`);
        if (m.alreadyGone) notes.push(`${m.alreadyGone} already absent`);
      }
      if (changed) edit.triggerMetadata = metadata;
    }
    if (op.name !== undefined && op.name !== rule.name) edit.name = op.name;
    if (op.enabled !== undefined && op.enabled !== rule.enabled) edit.enabled = op.enabled;
    if (op.actions && !sameActions(liveActions, normalizeSpecActions(op.actions, ctx.resolve))) edit.actions = toActionOptions(op.actions, ctx.resolve);
    if (op.exemptRolesAdd?.length || op.exemptRolesRemove?.length) {
      const after = mergeSet([...rule.exemptRoles.keys()], (op.exemptRolesAdd ?? []).map(ctx.resolve), (op.exemptRolesRemove ?? []).map(ctx.resolve));
      if (after.length > AUTOMOD_LIMITS.exemptRoles) throw new Error(`exempt roles would exceed ${AUTOMOD_LIMITS.exemptRoles}`);
      edit.exemptRoles = after;
    }
    if (op.exemptChannelsAdd?.length || op.exemptChannelsRemove?.length) {
      const after = mergeSet([...rule.exemptChannels.keys()], (op.exemptChannelsAdd ?? []).map(ctx.resolve), (op.exemptChannelsRemove ?? []).map(ctx.resolve));
      if (after.length > AUTOMOD_LIMITS.exemptChannels) throw new Error(`exempt channels would exceed ${AUTOMOD_LIMITS.exemptChannels}`);
      edit.exemptChannels = after;
    }

    if (Object.keys(edit).length === 0) return { note: [...notes, "no changes needed"].join(", ") };
    await ctx.guild.autoModerationRules.edit(rule.id, { ...edit, reason: ctx.reason });
    return notes.length ? { note: notes.join(", ") } : {};
  },
};

export const automodHandlers: OpHandler[] = [createHandler, editHandler] as OpHandler[];
