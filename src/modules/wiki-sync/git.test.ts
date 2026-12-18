import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resolveGitAuth, wikiGit } from "./git.ts";

let originalSshAuthSock: string | undefined;

beforeEach(() => {
  originalSshAuthSock = process.env["SSH_AUTH_SOCK"];
});

afterEach(() => {
  if (originalSshAuthSock === undefined) delete process.env["SSH_AUTH_SOCK"];
  else process.env["SSH_AUTH_SOCK"] = originalSshAuthSock;
});

describe("resolveGitAuth", () => {
  test("ssh:// uses GIT_SSH_COMMAND and no config pairs when SSH_AUTH_SOCK is set", () => {
    process.env["SSH_AUTH_SOCK"] = "/tmp/fake-agent-sock";
    const auth = resolveGitAuth("ssh://git@example.com:2222/org/repo.git");
    expect(auth.env["GIT_SSH_COMMAND"]).toContain("ssh");
    expect(auth.env.GIT_CONFIG_COUNT).toBeUndefined();
  });

  test("simple-git accepts the fixed SSH transport command without connecting", async () => {
    process.env["SSH_AUTH_SOCK"] = "/tmp/fake-agent-sock";
    expect((await wikiGit(process.cwd(), "ssh://git@example.org/wiki.git").version()).installed).toBe(true);
  });

  test("ssh:// throws when SSH_AUTH_SOCK is not set", () => {
    delete process.env["SSH_AUTH_SOCK"];
    expect(() => resolveGitAuth("ssh://git@example.com:2222/org/repo.git")).toThrow(/ssh-agent/);
  });

  test("https:// builds a Basic auth header from the token, not embedded in the URL", () => {
    const auth = resolveGitAuth("https://example.com/org/repo.git", "my-token");
    expect(auth.env.GIT_CONFIG_COUNT).toBe("1");
    expect(auth.env.GIT_CONFIG_KEY_0).toBe("http.https://example.com/org/repo.git.extraHeader");
    expect(auth.env.GIT_CONFIG_VALUE_0).toBe(`Authorization: Basic ${Buffer.from("oauth2:my-token").toString("base64")}`);
  });

  test("https:// throws when WIKI_SYNC_HTTPS_TOKEN is not set", () => {
    expect(() => resolveGitAuth("https://example.com/org/repo.git", "")).toThrow(/WIKI_SYNC_HTTPS_TOKEN/);
  });

  test("throws for an unsupported scheme", () => {
    expect(() => resolveGitAuth("git://example.com/org/repo.git")).toThrow(/unsupported scheme/);
  });
});
