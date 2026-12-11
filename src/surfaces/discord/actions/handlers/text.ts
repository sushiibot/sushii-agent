import { escapeMarkdown } from "discord.js";

const ZWSP = "\u200b";
const CONTROL = /[\r\n\0]/;

// escapeMarkdown misses mentions, repeated masked links and 4+ backtick runs, so those characters are escaped here.
export function md(text: string): string {
  return escapeMarkdown(text.replace(/[\r\n\0]+/g, " "), {
    codeBlock: false,
    inlineCode: false,
    maskedLink: false,
    heading: true,
    bulletedList: true,
    numberedList: true,
  }).replace(/[`[<@]/g, "\\$&");
}

/** Makes text safe inside a code block: backslash escapes render literally there, so break up backticks instead. */
export function fence(text: string): string {
  return text.replace(/[\r\n\0]+/g, " ").replace(/`/g, `\`${ZWSP}`);
}

export function hasControlChars(text: string): boolean {
  return CONTROL.test(text);
}
