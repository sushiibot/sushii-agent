import { z } from "zod";

// Shared with local-dispatch/daemon.ts — keep the two sides in step.

export const projectInfoSchema = z.object({
  name: z.string().min(1).max(100),
  about: z.string().max(500).optional(),
});
export type ProjectInfo = z.infer<typeof projectInfoSchema>;

export const daemonMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), projects: z.array(projectInfoSchema).max(200) }),
  z.object({ type: z.literal("ping") }),
  z.object({ type: z.literal("accepted"), id: z.string() }),
  z.object({
    type: z.literal("finished"),
    id: z.string(),
    status: z.enum(["completed", "failed", "needs_input"]),
    threadId: z.string().optional(),
    reply: z.string().optional(),
    error: z.string().optional(),
  }),
]);
export type DaemonMessage = z.infer<typeof daemonMessageSchema>;

export interface DispatchedTask {
  id: string;
  project: string;
  title: string;
  prompt: string;
  /** Server-derived owner/conversation binding, never supplied by the model. */
  scope?: string;
  continueThread?: string;
}

export type ServerMessage =
  | { type: "task"; task: DispatchedTask }
  /** Confirms a `finished` was stored, so the daemon can stop re-sending it after reconnects. */
  | { type: "ack"; id: string }
  | { type: "pong" };
