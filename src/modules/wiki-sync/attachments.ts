import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AttachmentSource, FetchedAttachment, Replacement } from "./context.ts";
import type { WikiSyncMessage } from "../../db/wikiSync.ts";
import { pdfInfo, pdfImageCounts, renderPdfPage, runPdfSpawn } from "../../utils/pdf.ts";
import { fetchPdfBytes, fetchPublicResponse, readLimitedBytes } from "../../utils/pdfDownload.ts";
import { isPdf } from "../../utils/attachmentUrls.ts";
import { getLogger } from "../../logger.ts";

const logger = getLogger("wiki-sync:attachments");

const MAX_BYTES = Number(Bun.env.WIKI_SYNC_ATTACHMENT_MAX_BYTES ?? 25 * 1024 * 1024);
const PDF_MAX_PAGES = Number(Bun.env.WIKI_SYNC_PDF_MAX_PAGES ?? 12);
const PDF_DPI = Number(Bun.env.WIKI_SYNC_PDF_DPI ?? 150);
const DOWNLOAD_CONCURRENCY = 4;
export const MESSAGE_CONCURRENCY = 4;

const FETCH_TIMEOUT_MS = Number(Bun.env.WIKI_SYNC_ATTACHMENT_FETCH_TIMEOUT_MS ?? 30_000);
const PDF_TIMEOUT_MS = Number(Bun.env.WIKI_SYNC_PDF_TIMEOUT_MS ?? 60_000);

/** Minimum extracted non-whitespace chars per page before text is preferred over rasterization. */
const PDF_MIN_TEXT_CHARS_PER_PAGE = 16;
/** Absolute floor applied when the page count can't be determined. */
const PDF_MIN_TEXT_CHARS_FLOOR = 32;

const TEXT_LIKE_EXT_RE = /\.(txt|md|csv|log|json|ya?ml|ts|tsx|js|jsx|py|rb|go|rs|java|c|cpp|h|hpp|sh|toml|ini)$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp)$/i;

function isImage(contentType: string | null, name: string): boolean {
  return (!!contentType && contentType.startsWith("image/")) || IMAGE_EXT_RE.test(name);
}

function isTextLike(contentType: string | null, name: string): boolean {
  if (contentType && (contentType.startsWith("text/") || contentType.includes("json") || contentType.includes("csv"))) {
    return true;
  }
  return TEXT_LIKE_EXT_RE.test(name);
}

function safeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 150) || "file";
}

export async function runPool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  let index = 0;
  async function worker(): Promise<void> {
    while (index < items.length) {
      const item = items[index++]!;
      await fn(item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

async function downloadBytes(attachment: FetchedAttachment): Promise<Uint8Array | null> {
  if (attachment.size > MAX_BYTES) {
    logger.warn({ attachmentId: attachment.id, size: attachment.size }, "attachment exceeds max size, skipping");
    return null;
  }
  try {
    if (isPdf(attachment.name, attachment.contentType)) return await fetchPdfBytes(attachment.url, MAX_BYTES, FETCH_TIMEOUT_MS);
    const { response: res } = await fetchPublicResponse(attachment.url, AbortSignal.timeout(FETCH_TIMEOUT_MS));
    if (!res.ok) {
      await res.body?.cancel();
      logger.warn({ attachmentId: attachment.id, status: res.status }, "attachment download failed");
      return null;
    }
    return await readLimitedBytes(res, MAX_BYTES);
  } catch (err) {
    logger.warn({ err, attachmentId: attachment.id }, "attachment download timed out or errored");
    return null;
  }
}

export function runSpawn(cmd: string[], timeoutMs = PDF_TIMEOUT_MS) {
  return runPdfSpawn(cmd, timeoutMs);
}

async function materializeImage(msgDir: string, attachment: FetchedAttachment): Promise<Replacement | null> {
  const bytes = await downloadBytes(attachment);
  if (!bytes) return null;
  await mkdir(msgDir, { recursive: true });
  const filePath = join(msgDir, `${attachment.id}-${safeName(attachment.name)}`);
  await writeFile(filePath, bytes);
  return { url: resolve(filePath) };
}

async function materializeText(msgDir: string, attachment: FetchedAttachment): Promise<Replacement | null> {
  const bytes = await downloadBytes(attachment);
  if (!bytes) return null;
  await mkdir(msgDir, { recursive: true });
  const filePath = join(msgDir, `${attachment.id}-${safeName(attachment.name)}`);
  await writeFile(filePath, bytes);
  return { url: resolve(filePath) };
}

async function materializePdf(msgDir: string, attachment: FetchedAttachment): Promise<Replacement | null> {
  const bytes = await downloadBytes(attachment);
  if (!bytes) return null;
  await mkdir(msgDir, { recursive: true });

  const pdfPath = join(msgDir, `${attachment.id}-${safeName(attachment.name)}`);
  await writeFile(pdfPath, bytes);

  const { pages: pageCount } = await pdfInfo(pdfPath, PDF_TIMEOUT_MS);

  const txtPath = `${pdfPath}.txt`;
  const textResult = await runSpawn(["pdftotext", pdfPath, txtPath]);
  if (textResult.ok) {
    try {
      const text = await readFile(txtPath, "utf8");
      const nonWhitespaceLen = text.replace(/\s+/g, "").length;
      const minChars = pageCount ? Math.max(PDF_MIN_TEXT_CHARS_PER_PAGE * pageCount, PDF_MIN_TEXT_CHARS_FLOOR) : PDF_MIN_TEXT_CHARS_FLOOR;
      if (nonWhitespaceLen > minChars) {
        const counts = await pdfImageCounts(pdfPath, PDF_TIMEOUT_MS);
        const images: string[] = [];
        for (const page of [...(counts?.keys() ?? [])].slice(0, PDF_MAX_PAGES)) {
          const prefix = join(msgDir, `${attachment.id}-pg-${page}`);
          if (await renderPdfPage(pdfPath, prefix, page, "png", PDF_DPI, PDF_TIMEOUT_MS)) {
            images.push(resolve(prefix + ".png"));
          }
        }
        return images.length ? { url: resolve(txtPath), extra: ` pages: ${images.join(", ")}` } : { url: resolve(txtPath) };
      }
    } catch (err) {
      logger.debug({ err, attachmentId: attachment.id }, "pdftotext output unreadable, falling back to rasterize");
    }
  } else {
    logger.debug({ stderr: textResult.stderr, attachmentId: attachment.id }, "pdftotext unavailable or failed, falling back to rasterize");
  }

  // A later page can have a different size or CropBox from page one.
  const pages: string[] = [];
  const lastPage = Math.min(pageCount ?? PDF_MAX_PAGES, PDF_MAX_PAGES);
  for (let page = 1; page <= lastPage; page++) {
    const prefix = join(msgDir, `${attachment.id}-pg-${page}`);
    if (!await renderPdfPage(pdfPath, prefix, page, "png", PDF_DPI, PDF_TIMEOUT_MS)) break;
    pages.push(resolve(prefix + ".png"));
  }

  if (pages.length === 0) {
    logger.warn({ attachmentId: attachment.id }, "pdftoppm produced no pages, leaving pdf label unchanged");
    return null;
  }
  return { url: pages[0]!, extra: pages.length > 1 ? ` pages: ${pages.join(", ")}` : undefined };
}

async function materializeOne(msgDir: string, attachment: FetchedAttachment): Promise<Replacement | null> {
  if (isImage(attachment.contentType, attachment.name)) return materializeImage(msgDir, attachment);
  if (isPdf(attachment.name, attachment.contentType)) return materializePdf(msgDir, attachment);
  if (isTextLike(attachment.contentType, attachment.name)) return materializeText(msgDir, attachment);
  return null;
}

/**
 * Rewrites a message's content so any attachment references point at local files instead of the
 * surface's own (often already-expired) URLs. Both the detection of which attachments to fetch and
 * the reference-rewriting are delegated to the surface's `AttachmentSource` — this stays neutral,
 * doing only the download + pdf/image materialization.
 *
 * Never throws: any failure (deleted message, lost access, missing pdftotext/pdftoppm, a single
 * attachment's download failing) degrades to leaving the affected reference(s) as-is rather than
 * failing the whole sweep.
 */
export async function materializeMessageAttachments(
  source: AttachmentSource,
  attachmentsDir: string,
  message: WikiSyncMessage,
): Promise<string> {
  let attachments: FetchedAttachment[];
  try {
    attachments = await source.attachmentsFor(message);
  } catch (err) {
    logger.warn({ err, channelId: message.channelId, messageId: message.messageId }, "failed to fetch message attachments");
    return message.content;
  }

  if (attachments.length === 0) {
    return message.content;
  }

  const msgDir = join(attachmentsDir, message.messageId);
  const replacements = new Map<string, Replacement>();

  await runPool(attachments, DOWNLOAD_CONCURRENCY, async (attachment) => {
    try {
      const replacement = await materializeOne(msgDir, attachment);
      if (replacement) replacements.set(attachment.id, replacement);
    } catch (err) {
      logger.warn({ err, attachmentId: attachment.id }, "failed to materialize attachment, leaving label unchanged");
    }
  });

  if (replacements.size === 0) {
    return message.content;
  }
  return source.rewriteAttachmentLinks(message.content, replacements);
}
