import type { AgentCore } from "./core/contracts.ts";
import { getLogger } from "./logger.ts";

const logger = getLogger("shutdown");

export async function stopWithin(name: string, stop: () => Promise<unknown> | void, timeoutMs = 3_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      stop(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Shutdown timeout")), timeoutMs);
      }),
    ]);
  } catch (err) {
    logger.warn({ err, name }, "Shutdown step failed or timed out");
  } finally {
    clearTimeout(timer);
  }
}

/** Include work before the core sees an inbound, such as a thread or user lookup. */
export class SurfaceHandlers {
  private readonly inFlight = new Set<Promise<void>>();

  async track(handler: Promise<void>) {
    this.inFlight.add(handler);
    try {
      await handler;
    } finally {
      this.inFlight.delete(handler);
    }
  }

  async drainHandlers(timeoutMs: number) {
    if (!this.inFlight.size) return;
    await stopWithin("surface handlers", async () => {
      while (this.inFlight.size) await Promise.allSettled(this.inFlight);
    }, timeoutMs);
  }
}

export async function drainForShutdown(
  cores: AgentCore[], surfaces: Pick<SurfaceHandlers, "drainHandlers">[], timeoutMs: number,
) {
  // The core enters drain synchronously so handlers still preparing an inbound will park it.
  // Check again for arrivals while another surface was draining, within the same deadline.
  const deadline = Date.now() + timeoutMs;
  const drainHandlers = () => surfaces.map(surface => surface.drainHandlers(Math.max(0, deadline - Date.now())));
  await Promise.all([
    ...cores.map(core => core.drain(timeoutMs).catch(err => logger.error({ err }, "Drain failed"))),
    ...drainHandlers(),
  ]);
  if (Date.now() < deadline) await Promise.all(drainHandlers());
}
