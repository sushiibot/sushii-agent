// Interactive T3 MCP PKCE grant. Only this machine holds the access token.
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed } from "@modelcontextprotocol/sdk/shared/auth.js";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const dir = join(homedir(), ".config/sushii-local-dispatch");
const serverUrl = "http://127.0.0.1:3773/mcp";
const port = 43181;
const origin = `http://127.0.0.1:${port}`;
const redirect = origin + "/callback";
const state = crypto.randomUUID();
let verifier = "",
  authorize = "";
let client: OAuthClientInformationMixed | undefined;
const provider: OAuthClientProvider = {
  redirectUrl: redirect,
  clientMetadata: {
    client_name: "Sushii owner dispatch",
    redirect_uris: [redirect],
    grant_types: ["authorization_code"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: "orchestration:read orchestration:operate",
  },
  state: () => state,
  clientInformation: () => client,
  saveClientInformation: (info) => {
    client = info;
  },
  tokens: () => undefined,
  saveTokens(tokens) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, crypto.randomUUID());
    writeFileSync(tmp, tokens.access_token, { mode: 0o600, flag: "wx" });
    renameSync(tmp, join(dir, "t3-mcp-token"));
  },
  saveCodeVerifier: (value) => {
    verifier = value;
  },
  codeVerifier: () => verifier,
  redirectToAuthorization: (url) => {
    authorize = url.toString();
  },
};
await auth(provider, { serverUrl });
if (!authorize || new URL(authorize).origin !== new URL(serverUrl).origin)
  throw Error("Unexpected authorization endpoint");
const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(request) {
    const url = new URL(request.url);
    // Log only route categories. Never record the OAuth query, headers, or code.
    const local = url.origin === origin || url.origin === `http://localhost:${port}`;
    const start = ["/", "/connect", "/connect/"].includes(url.pathname);
    const kind = start ? "start" : url.pathname === "/callback" ? "callback" : "other";
    console.log("Login request", request.method, local ? "local" : "forwarded", kind);
    const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
    if (!local) {
      return new Response(`This link was forwarded. Paste ${origin}/ into a browser on the computer running T3 Code.`, {
        status: 400,
        headers,
      });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Open the sign-in link in your desktop browser.", { status: 405, headers });
    }
    if (start) return new Response(null, { status: 302, headers: { ...headers, location: authorize } });
    if (url.pathname !== "/callback") return new Response("Unknown login path.", { status: 404, headers });
    if (url.origin !== origin || request.method !== "GET")
      return new Response("Callback address changed. Restart sign-in on this desktop.", { status: 400, headers });
    const code = url.searchParams.get("code");
    if (!code || url.searchParams.get("state") !== state || url.searchParams.get("iss") !== new URL(serverUrl).origin)
      return new Response("Invalid or declined authorization.", { status: 400 });
    try {
      if ((await auth(provider, { serverUrl, authorizationCode: code })) !== "AUTHORIZED") throw Error();
      console.log("T3 MCP authorized");
      setTimeout(() => void server.stop(), 500);
      return new Response("Sushii connected to T3 Code. You can close this tab.", {
        headers: { "cache-control": "no-store" },
      });
    } catch {
      return new Response("Authorization failed. Restart the local login.", { status: 400 });
    }
  },
});
console.log("Open " + origin + "/connect on this computer to authorize T3 MCP.");
setTimeout(() => void server.stop(), 15 * 60_000).unref();
