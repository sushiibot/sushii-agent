import { describe, expect, test } from "bun:test";
import { fence, hasControlChars, md } from "./text.ts";

describe("text helpers", () => {
  test("md escapes markdown, mentions and line breaks", () => {
    expect(md("**a** ||b|| `c`")).toBe("\\*\\*a\\*\\* \\|\\|b\\|\\| \\`c\\`");
    expect(md("<@&1> @everyone")).toBe("\\<\\@&1> \\@everyone");
    expect(md("a\n# b")).toBe("a # b");
    expect(md("[x](https://e.com)")).toStartWith("\\[x]");
    expect(md("[ok](x) [Nitro](https://evil.example)")).toBe("\\[ok](x) \\[Nitro](https://evil.example)");
    expect(md("a````b")).toBe("a\\`\\`\\`\\`b");
  });

  test("fence breaks up backticks and collapses line breaks", () => {
    expect(fence("a```b\nc")).not.toContain("```");
    expect(fence("a```b\nc")).not.toContain("\n");
  });

  test("hasControlChars", () => {
    expect(hasControlChars("a\rb")).toBe(true);
    expect(hasControlChars("a\0")).toBe(true);
    expect(hasControlChars("plain name")).toBe(false);
  });
});
