import { ComponentType, type Message } from "discord.js";
import type {
  ContainerComponent,
  FileComponent,
  MediaGalleryComponent,
  SectionComponent,
  TextDisplayComponent,
  ThumbnailComponent,
} from "discord.js";

import type { DiscordAttachmentInfo } from "../core/tools/hosts.ts";
import { isDiscordCdnUrl, isImageUrl, isVisionImageType } from "./attachmentUrls.ts";

type AnyComponent = Message["components"][number];

export function isImageAttachment(a: Pick<DiscordAttachmentInfo, "name" | "contentType">): boolean {
  return a.contentType ? isVisionImageType(a.contentType) : isImageUrl(a.name);
}

export function discordMessageAttachments(message: Message): DiscordAttachmentInfo[] {
  const files = new Map<string, DiscordAttachmentInfo>();
  function add(file: DiscordAttachmentInfo) {
    if (!isDiscordCdnUrl(file.url)) return;
    const key = new URL(file.url).pathname;
    if (!files.has(key)) files.set(key, file);
  }
  function collect(components: readonly AnyComponent[]) {
    for (const component of components) {
      if (component.type === ComponentType.Container || component.type === ComponentType.Section) {
        collect(component.components as AnyComponent[]);
      } else if (component.type === ComponentType.File) {
        const { file, data } = component;
        if (!isDiscordCdnUrl(file.url)) continue;
        const parts = new URL(file.url).pathname.split("/");
        add({
          id: file.data?.attachment_id ?? parts.at(-2) ?? "",
          url: file.url, name: data?.name ?? parts.at(-1) ?? "file",
          contentType: file.data?.content_type ?? null, size: data?.size ?? 0,
        });
      }
    }
  }
  for (const item of [message, ...message.messageSnapshots.values()]) {
    for (const { id, name, url, contentType, size } of item.attachments.values()) {
      add({ id, name, url, contentType: contentType ?? null, size });
    }
    collect(item.components as AnyComponent[]);
  }
  return [...files.values()];
}

export function replyQuote(message: Message): string {
  const quote = buildMessageContent(message);
  if (quote.length <= 4000) return quote;
  // Keep filenames and the message anchor so a tool can refresh even an expired URL.
  const labels = discordMessageAttachments(message).slice(0, 10)
    .map(a => `[${isImageAttachment(a) ? "image" : "file"}: ${a.name.slice(0, 256)}]`).join(" ");
  const suffix = labels ? "… " + labels : "…";
  return quote.slice(0, 4000 - suffix.length) + suffix;
}

function mediaLabel(url: string): string {
  const filename = url.split("/").pop()?.split("?")[0] ?? "file";
  const type = isImageUrl(url) ? "image" : "file";
  return `[${type}: ${filename}](${url})`;
}

/** Collects image URLs from Section thumbnails, MediaGallery items, and File components — these aren't listed in `message.attachments` once referenced by a component. */
export function collectComponentImageUrls(components: readonly AnyComponent[]): string[] {
  const urls: string[] = [];
  for (const comp of components) {
    switch (comp.type) {
      case ComponentType.Section: {
        const section = comp as SectionComponent;
        urls.push(...collectComponentImageUrls(section.components as AnyComponent[]));
        if (section.accessory.type === ComponentType.Thumbnail) {
          const url = (section.accessory as ThumbnailComponent).media.url;
          if (isImageUrl(url)) urls.push(url);
        }
        break;
      }
      case ComponentType.Container:
        urls.push(...collectComponentImageUrls((comp as ContainerComponent).components as AnyComponent[]));
        break;
      case ComponentType.MediaGallery:
        for (const item of (comp as MediaGalleryComponent).items) {
          if (isImageUrl(item.media.url)) urls.push(item.media.url);
        }
        break;
      case ComponentType.File: {
        const url = (comp as FileComponent).file.url;
        if (isImageUrl(url)) urls.push(url);
        break;
      }
    }
  }
  return urls;
}

function flattenComponents(components: readonly AnyComponent[]): string[] {
  const parts: string[] = [];
  for (const comp of components) {
    switch (comp.type) {
      case ComponentType.TextDisplay:
        parts.push((comp as TextDisplayComponent).content);
        break;
      case ComponentType.Section: {
        const section = comp as SectionComponent;
        parts.push(...flattenComponents(section.components as AnyComponent[]));
        if (section.accessory.type === ComponentType.Thumbnail) {
          parts.push(mediaLabel((section.accessory as ThumbnailComponent).media.url));
        }
        break;
      }
      case ComponentType.Container:
        parts.push(...flattenComponents((comp as ContainerComponent).components as AnyComponent[]));
        break;
      case ComponentType.MediaGallery:
        for (const item of (comp as MediaGalleryComponent).items) {
          parts.push(mediaLabel(item.media.url));
        }
        break;
      case ComponentType.File:
        parts.push(mediaLabel((comp as FileComponent).file.url));
        break;
    }
  }
  return parts;
}

export function flattenEmbeds(message: Pick<Message, "embeds">): string[] {
  return message.embeds.map((embed) => {
    const parts: string[] = [];
    if (embed.title) parts.push(embed.title);
    if (embed.description) parts.push(embed.description);
    for (const field of embed.fields) {
      if (field.name === "decision_id") continue;
      parts.push(`${field.name}: ${field.value}`);
    }
    if (embed.footer?.text) parts.push(embed.footer.text);
    return `[embed: ${parts.join(" | ")}]`;
  });
}

type MessageLike = Pick<
  Message,
  "content" | "stickers" | "attachments" | "embeds" | "components"
>;

function flattenMessageFields(msg: MessageLike): string[] {
  const parts: string[] = [];

  if (msg.content) {
    parts.push(msg.content);
  }
  for (const sticker of msg.stickers.values()) {
    parts.push(`[sticker: ${sticker.name}]`);
  }
  for (const attachment of msg.attachments.values()) {
    const label = attachment.name ?? "file";
    const type = attachment.contentType?.split("/")[0] ?? "attachment";
    parts.push(`[${type}: ${label}](${attachment.url})`);
  }
  parts.push(...flattenEmbeds(msg));
  parts.push(...flattenComponents(msg.components as AnyComponent[]));

  return parts;
}

/** Build a single content string from a discord.js Message. */
export function buildMessageContent(message: Message): string {
  const parts = flattenMessageFields(message);

  for (const [messageId, snapshot] of message.messageSnapshots) {
    const ref = message.reference;
    const guildId = ref?.guildId;
    const channelId = ref?.channelId;
    const url =
      guildId && channelId
        ? `https://discord.com/channels/${guildId}/${channelId}/${messageId}`
        : null;

    const inner = flattenMessageFields(snapshot as MessageLike).join(" ") || "[empty message]";
    parts.push(url ? `[forwarded from ${url}: ${inner}]` : `[forwarded: ${inner}]`);
  }

  return parts.join(" ") || "[empty message]";
}

/** Only fetch Discord-hosted images, including Discord's proxy for an external embed. */
export function discordImageUrls(message: Message): string[] {
  const urls = new Set<string>();
  function add(value: string | null | undefined) {
    if (value && isDiscordCdnUrl(value)) urls.add(value);
  }
  for (const item of [message, ...message.messageSnapshots.values()]) {
    for (const a of item.attachments.values()) {
      if (isImageAttachment(a)) add(a.url);
    }
    for (const embed of item.embeds) {
      for (const image of [embed.image, embed.thumbnail]) add(image?.proxyURL ?? image?.url);
    }
    for (const url of collectComponentImageUrls(item.components as AnyComponent[])) add(url);
  }
  return [...urls];
}
