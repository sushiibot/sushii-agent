import type { ToolContext, ToolEntry, ToolHosts } from "../../contracts.ts";
import { isDiscordCdnUrl, isPdf } from "../../../utils/attachmentUrls.ts";
import { fetchPdfBytes, formatPdfResult, inspectPdfBuffer, MAX_RENDER_PAGES_PER_CALL, PdfError } from "../../../utils/pdf.ts";
import { MAX_PDF_BYTES } from "../../../utils/pdfDownload.ts";

const pageNumber = { type: "integer", minimum: 1 };

export const readPdfEntry: ToolEntry = {
  name: "read_pdf",
  definition: {
    name: "read_pdf",
    description: "Read a PDF by URL or Discord channel_id + message_id. Follow next_page and char_offset for complete text. Use render_pages for screenshots, diagrams or scans.",
    parameters: {
      type: "object",
      properties: {
        channel_id: { type: "string" },
        message_id: { type: "string" },
        attachment_name: { type: "string", description: "Exact filename when the message has multiple PDFs." },
        url: { type: "string" },
        start_page: pageNumber,
        end_page: pageNumber,
        char_offset: { type: "integer", minimum: 0, description: "Resume a dense start_page at this offset." },
        render_pages: { type: "array", items: pageNumber, maxItems: MAX_RENDER_PAGES_PER_CALL },
      },
    },
  },
  requiresHosts: [],
  async execute(input, ctx: ToolContext & Pick<ToolHosts, "discord">) {
    let url = input.url as string | undefined;
    if (input.channel_id || input.message_id) {
      if (url || !input.channel_id || !input.message_id) return { content: "Provide either url or both channel_id and message_id." };
      if (!ctx.discord?.fetchMessageAttachments) return { content: "Discord attachments unavailable. Provide a PDF URL." };
      const files = await ctx.discord.fetchMessageAttachments({
        channelId: input.channel_id as string, messageId: input.message_id as string,
      });
      if ("error" in files) return { content: files.error };
      const pdfs = files.filter(f => isPdf(f.name, f.contentType));
      if (!pdfs.length) return { content: "No PDF attachments found on that message." };
      const file = input.attachment_name ? pdfs.find(f => f.name === input.attachment_name) : pdfs.length === 1 ? pdfs[0] : undefined;
      if (!file) return { content: `Choose attachment_name from: ${pdfs.map(f => f.name).join(", ")}` };
      if (!isDiscordCdnUrl(file.url)) return { content: "Expected a Discord CDN attachment." };
      if (file.size > MAX_PDF_BYTES) return { content: "PDF exceeds the 25 MB limit." };
      url = file.url;
    } else if (!url || !URL.canParse(url)) {
      return { content: "Provide a valid PDF URL or both channel_id and message_id." };
    }

    try {
      const pdf = await inspectPdfBuffer(await fetchPdfBytes(url, undefined, undefined, ctx.abortSignal), {
        outputBudget: ctx.outputBudget,
        signal: ctx.abortSignal,
        startPage: input.start_page as number | undefined,
        endPage: input.end_page as number | undefined,
        charOffset: input.char_offset as number | undefined,
        renderPages: ctx.images ? input.render_pages as number[] | undefined : undefined,
        autoRender: !!ctx.images,
      });
      if (pdf.rendered.length) ctx.images?.push(pdf.rendered.map(({ dataUrl, label }) => ({ url: dataUrl, label })));
      return { content: formatPdfResult(pdf, !!ctx.images) };
    } catch (err) {
      return { content: err instanceof PdfError ? err.message : "Unable to inspect this PDF." };
    }
  },
};
