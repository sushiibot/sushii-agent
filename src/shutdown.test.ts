import { expect, test } from "bun:test";
import { stopWithin, SurfaceHandlers } from "./shutdown.ts";

test("hung client disconnects and rejected stops cannot block the rest of shutdown", async () => {
  const hung = Promise.withResolvers<void>();
  await stopWithin("hung", () => hung.promise, 5);
  await stopWithin("rejected", async () => { throw new Error("disconnected"); }, 5);
  hung.reject(new Error("late rejection"));
  let stopped = false;
  await stopWithin("healthy", () => { stopped = true; });
  expect(stopped).toBe(true);
}, 1000);

test("handler drain respects its deadline even when preparation hangs", async () => {
  const handlers = new SurfaceHandlers();
  const hung = Promise.withResolvers<void>();
  const pending = handlers.track(hung.promise);
  await handlers.drainHandlers(5);
  hung.resolve();
  await pending;
}, 1000);
