import type { OpKind } from "../../../../core/tools/serverActions/ops.ts";
import type { OpHandler } from "../types.ts";
import { automodHandlers } from "./automod.ts";
import { channelHandlers } from "./channels.ts";
import { roleHandlers } from "./roles.ts";
import { serverHandlers } from "./server.ts";

export const HANDLERS: OpHandler[] = [...channelHandlers, ...roleHandlers, ...automodHandlers, ...serverHandlers];

export function handlerFor(kind: OpKind, handlers: readonly OpHandler[] = HANDLERS): OpHandler | undefined {
  return handlers.find((h) => (h.kinds as readonly OpKind[]).includes(kind));
}
