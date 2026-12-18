import { createHash, timingSafeEqual } from "node:crypto";
import type { Server, WebSocketHandler } from "bun";
import type { LocalDispatchHub } from "./hub.ts";

export const LOCAL_DISPATCH_PATH = "/local-dispatch";

/** Hashing both sides first gives equal-length buffers, so the comparison leaks nothing about length. */
export function bearerMatches(header: string | null, expected: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const given = createHash("sha256").update(header.slice("Bearer ".length)).digest();
  const want = createHash("sha256").update(expected).digest();
  return timingSafeEqual(given, want);
}

type SocketData = { localDispatch: true };

export interface LocalDispatchRoute {
  /** `undefined` when the request isn't for this route; `null` once upgraded. */
  handle(req: Request, server: Server<SocketData>): Response | null | undefined;
  websocket: WebSocketHandler<SocketData>;
}

export function createLocalDispatchRoute(hub: LocalDispatchHub, token: string): LocalDispatchRoute {
  return {
    handle(req, server) {
      if (new URL(req.url).pathname !== LOCAL_DISPATCH_PATH) return undefined;
      if (!bearerMatches(req.headers.get("Authorization"), token)) return new Response("unauthorized", { status: 401 });
      if (server.upgrade(req, { data: { localDispatch: true } })) return null;
      return new Response("expected a WebSocket upgrade", { status: 426 });
    },
    websocket: {
      idleTimeout: 120,
      sendPings: true,
      open(ws) {
        hub.connect(ws);
      },
      message(ws, message) {
        void hub.handle(ws, typeof message === "string" ? message : message.toString());
      },
      close(ws) {
        hub.disconnect(ws);
      },
    },
  };
}
