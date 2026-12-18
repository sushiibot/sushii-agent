import { MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType, type ThreadChannel } from "discord.js";
import { config } from "../../config.ts";
import { isAuthorized, spaceKey } from "../../orchestration/authz.ts";

interface ServerMemoryChange {
  title: string;
  before: string | null;
  after: string | null;
  signal?: AbortSignal;
}

// JSON distinguishes an absent note from the literal string "null". Escape formatting
// controls and fence delimiters so a note can't hide or rearrange the approval prompt.
function preview(change: ServerMemoryChange): string {
  const { title, before, after } = change;
  return JSON.stringify({ title, before, after }, null, 2).replace(/[`\p{Cf}]/gu, c =>
    c.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""),
  );
}

/** Confirm only the displayed change. The caller still checks for concurrent edits before writing. */
export async function confirmServerMemory(
  thread: ThreadChannel,
  authorId: string,
  change: ServerMemoryChange,
): Promise<boolean> {
  const guildId = thread.guildId;
  if (!config.guildConfig[guildId] || !authorId || change.signal?.aborted || change.before === change.after) return false;

  const nonce = crypto.randomUUID();
  const confirm = `memory:confirm:${nonce}`;
  const cancel = `memory:cancel:${nonce}`;
  const deleting = change.after === null;
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(confirm).setLabel(deleting ? "Delete server note" : "Save server note")
      .setStyle(deleting ? ButtonStyle.Danger : ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(cancel).setLabel("Cancel").setStyle(ButtonStyle.Secondary),
  );
  const heading = [
    `**${deleting ? "Delete" : change.before === null ? "Create" : "Update"} a shared server note?**`,
    "Server notes can be used in other threads across this server. Only the requester can confirm within 60 seconds.",
  ].join("\n");
  const data = preview(change);
  const inline = heading + "\n```json\n" + data + "\n```";
  const deadline = AbortSignal.timeout(60_000);
  const signal = change.signal ? AbortSignal.any([change.signal, deadline]) : deadline;
  const aborted = Promise.withResolvers<false>();
  const stop = () => aborted.resolve(false);
  signal.addEventListener("abort", stop, { once: true });

  const closed = "Confirmation expired or cancelled. No change was made.";
  let outcome = closed;
  const close = (content: string) => ({ content, components: [], attachments: [], allowedMentions: { parse: [] } });
  let cleanUp: (() => void) | undefined;

  async function request(): Promise<boolean> {
    const message = await thread.send({
      ...(inline.length <= 2000
        ? { content: inline }
        : { content: heading + "\nReview the complete change in the attached file.",
            files: [{ attachment: Buffer.from(data), name: "server-note-change.txt" }] }),
      components: [row],
      allowedMentions: { parse: [] },
    });
    if (signal.aborted) {
      void message.edit(close(closed)).catch(() => {});
      return false;
    }

    const collector = message.createMessageComponentCollector({
      componentType: ComponentType.Button,
      max: 1,
      filter: button => {
        if (button.customId !== confirm && button.customId !== cancel) return false;
        if (button.user.id === authorId) return true;
        void button.reply({ content: "Only the moderator who requested this change can confirm or cancel it.", flags: MessageFlags.Ephemeral }).catch(() => {});
        return false;
      },
    });
    cleanUp = () => {
      collector.stop();
      void message.edit(close(outcome)).catch(() => {});
    };
    const button = await collector.next;
    if (signal.aborted) return false;
    await button.deferUpdate();
    if (signal.aborted || button.customId !== confirm) return false;

    const member = await thread.guild.members.fetch({ user: authorId, force: true });
    const guild = config.guildConfig[guildId];
    if (signal.aborted) return false;
    if (!guild || member.id !== authorId ||
        !(guild.allowedRoles.some(role => member.roles.cache.has(role)) || isAuthorized("discord", authorId, spaceKey("discord", guildId)))) {
      outcome = "You no longer have permission to edit server notes. No change was made.";
      return false;
    }
    outcome = "Change confirmed. Check my reply for the result.";
    return true;
  }

  // Discord REST requests cannot all be aborted. Release the agent immediately even
  // when cancellation arrives during send, interaction acknowledgement or role refresh.
  try {
    return await Promise.race([request(), aborted.promise]) && !signal.aborted;
  } catch {
    outcome = "I couldn’t verify this confirmation. No change was made.";
    return false;
  } finally {
    signal.removeEventListener("abort", stop);
    cleanUp?.();
  }
}
