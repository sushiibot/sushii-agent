import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import simpleGit, { type SimpleGit } from "simple-git";
import { gitEnv } from "../../childEnv.ts";
import { config } from "../../config.ts";
import { getLogger } from "../../logger.ts";
import { registerSecretValue, secrets } from "../../secrets.ts";

const logger = getLogger("wiki-sync:git");

export const COMMITTER_NAME = "sushii-wiki-sync";
const COMMITTER_EMAIL = "wiki-sync@sushii.bot";

export interface WikiRepo {
  dir: string;
  git: SimpleGit;
}

interface GitAuth {
  env: Record<string, string>;
}

// Wrapped in `timeout` rather than relying on ssh's own ConnectTimeout: verified directly
// (against git.dreamcatcher.inc, from both a dev machine and the actual production host) that
// ConnectTimeout does NOT bound this failure mode -- a Cloudflare-fronted host can accept the
// TCP connection and then hang forever on the SSH protocol banner exchange, which
// ConnectTimeout never sees. Without a hard outer timeout an unreachable host hangs
// indefinitely, and since sweep.ts's inFlight guard only releases once this resolves, a single
// hung push would silently block every future sweep for that guild until the process restarts.
const SSH_COMMAND = `timeout 30 ssh -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15`;

/**
 * Resolves auth for either transport a wiki repo URL might use -- some git hosts behind
 * Cloudflare's proxy only forward HTTP(S), not raw SSH, so both need to work.
 *
 * ssh://  -- the private key is never read by this process; it's loaded into ssh-agent by the
 *            container entrypoint before this process starts (see docker-entrypoint.sh),
 *            specifically so the key never exists as a file this process's own filesystem
 *            tools could open. Only
 *            the agent socket is needed here.
 * https:// -- token passed via an http.extraHeader git config value, not embedded in the URL
 *            (repoUrl flows into notify.ts's commit-link derivation and gets logged; a
 *            credential embedded in the URL itself would leak into both).
 */
export function resolveGitAuth(repoUrl: string, httpsToken = secrets.WIKI_SYNC_HTTPS_TOKEN): GitAuth {
  const scheme = new URL(repoUrl).protocol;

  if (scheme === "ssh:") {
    if (!process.env["SSH_AUTH_SOCK"]) {
      throw new Error("wiki-sync repo URL is ssh:// but no push key is loaded into ssh-agent (SSH_AUTH_SOCK not set)");
    }
    return { env: { GIT_SSH_COMMAND: SSH_COMMAND } };
  }

  if (scheme === "https:" || scheme === "http:") {
    if (!httpsToken) {
      throw new Error("wiki-sync repo URL is http(s):// but WIKI_SYNC_HTTPS_TOKEN is not set");
    }
    const encoded = Buffer.from(`oauth2:${httpsToken}`).toString("base64");
    registerSecretValue(httpsToken);
    registerSecretValue(encoded);
    const authHeader = `Authorization: Basic ${encoded}`;
    // Git clone --config persists headers in .git/config. Scope credentials to Git child
    // processes and this remote instead, including the very first fetch.
    return { env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `http.${repoUrl}.extraHeader`, GIT_CONFIG_VALUE_0: authHeader } };
  }

  throw new Error(`wiki-sync repo URL has an unsupported scheme: ${scheme}`);
}

/** Only permit the transport-specific settings we construct here. gitEnv strips inherited
 * GIT_* overrides, and the SSH command is constant, independent of the repository URL. */
export function wikiGit(baseDir: string, repoUrl: string, httpsToken?: string): SimpleGit {
  const { env } = resolveGitAuth(repoUrl, httpsToken);
  return simpleGit({
    baseDir,
    unsafe: {
      allowUnsafeConfigEnvCount: env.GIT_CONFIG_COUNT === "1",
      allowUnsafeSshCommand: env.GIT_SSH_COMMAND === SSH_COMMAND,
    },
  }).env(gitEnv(env));
}

function requireRepoUrl(): string {
  const { repoUrl } = config.wikiSync;
  if (!repoUrl) throw new Error("wiki-sync is not configured: set WIKI_SYNC_REPO_URL");
  return repoUrl;
}

/** Clones the wiki repo for this guild if it doesn't exist locally yet, then pulls latest. */
export async function openWikiRepo(guildId: string): Promise<WikiRepo> {
  const repoUrl = requireRepoUrl();
  const dir = resolve(join(config.wikiSync.cloneDir, guildId));
  await mkdir(dirname(dir), { recursive: true });

  const alreadyCloned = existsSync(join(dir, ".git"));

  if (!alreadyCloned) {
    logger.info({ guildId, dir }, "cloning wiki repo");
    await wikiGit(dirname(dir), repoUrl).clone(repoUrl, dir);
  }

  const git = wikiGit(dir, repoUrl);

  if (alreadyCloned) {
    // Migrate dedicated checkouts created by the earlier persistent-header implementation.
    if ((await git.getConfig("http.extraHeader", "local")).value) {
      await git.raw(["config", "--local", "--unset-all", "http.extraHeader"]);
    }
    if (!(await git.status()).isClean()) throw new Error("Wiki checkout already has pending changes");
    logger.info({ guildId, dir }, "pulling wiki repo");
    await git.fetch();
    await git.reset(["--hard", "origin/HEAD"]);
  }

  await git.addConfig("user.name", COMMITTER_NAME);
  await git.addConfig("user.email", COMMITTER_EMAIL);

  return { dir, git };
}

/** Stages everything, commits (no-ops if nothing changed), and pushes. Returns the commit sha, or null if there was nothing to commit. */
export async function commitAndPush(repo: WikiRepo, message: string): Promise<string | null> {
  await repo.git.add(["-A"]);
  const status = await repo.git.status();
  if (status.files.length === 0) {
    return null;
  }
  const result = await repo.git.commit(message);
  await repo.git.push("origin", "HEAD");
  return result.commit;
}

/**
 * Each source shares the same dedicated clone, serialized by the sweep lock. A failed push
 * can leave a local commit, and interrupted edits can leave new pages and staged files.
 * Never let the next source publish those. Refuse a dirty starting tree before any mutation.
 */
export async function withCleanWikiCheckout<T>(
  repo: WikiRepo,
  run: () => Promise<T>,
  pushed: () => boolean,
): Promise<T> {
  const { git } = repo;
  if (!(await git.status()).isClean()) throw new Error("Wiki checkout already has pending changes");
  const head = (await git.revparse(["HEAD"])).trim();
  try {
    const result = await run();
    if (!(await git.status()).isClean()) throw new Error("Wiki session left uncommitted changes");
    return result;
  } catch (error) {
    await git.reset(["--hard", pushed() ? "HEAD" : head]);
    await git.clean("fd");
    throw error;
  }
}
