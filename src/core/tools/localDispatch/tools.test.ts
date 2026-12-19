import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { config } from "../../../config.ts";
import { applySchema } from "../../../db/index.ts";
import { getLocalDispatchHub, LocalDispatchHub, setLocalDispatchHub } from "../../../localDispatch/hub.ts";
import { LocalTaskStore } from "../../../localDispatch/store.ts";
import type { LocalTaskApproval } from "../hosts.ts";
import { dispatchLocalTaskEntry } from "./tools.ts";

const originalPrincipals = config.principals;
const originalHub = getLocalDispatchHub();
const input = { title: "Fix it", project: "infra", instructions: "Check the webhook", context: "500" };
let db: Database;
let store: LocalTaskStore;

beforeEach(() => {
  config.principals = { me: { owner: true, identities: { discord: "owner" } } };
  db = new Database(":memory:");
  applySchema(db);
  store = new LocalTaskStore(db);
  store.setProjects([{ name: "infra" }]);
  setLocalDispatchHub(new LocalDispatchHub(store, async () => {}));
});

afterEach(() => {
  config.principals = originalPrincipals;
  setLocalDispatchHub(originalHub);
  db.close();
});

function execute(
  confirmLocalTask?: (request: LocalTaskApproval) => Promise<boolean>,
  owner = "owner",
  abortSignal?: AbortSignal,
  args: Record<string, unknown> = input,
  conversationId = "thread",
) {
  const space = { surface: "discord" as const, spaceId: "server" };
  return dispatchLocalTaskEntry.execute(args, {
    space,
    conversation: { ...space, conversationId },
    owner: { surface: "discord", username: "owner", userId: owner },
    discord: { confirmLocalTask } as never,
    abortSignal,
    log: null,
    memory: {} as never,
    store: {} as never,
  });
}

test("approval previews the exact task before any offline queue write", async () => {
  let preview: LocalTaskApproval | undefined;
  await execute(async (request) => {
    expect(store.undelivered()).toEqual([]);
    preview = request;
    return true;
  });
  const tasks = store.undelivered();
  expect(tasks).toHaveLength(1);
  expect(preview).toMatchObject({
    ownerId: "owner",
    conversationId: "thread",
    project: "infra",
    title: "Fix it",
    prompt: tasks[0].prompt,
  });
  expect(tasks[0]).toMatchObject({
    createdBy: "owner",
    originConversationId: "thread",
    project: "infra",
    title: "Fix it",
  });
  expect(tasks[0].prompt).toContain("Check the webhook");
});

test("missing, failed or refused approval never writes a task", async () => {
  await execute();
  await execute(async () => {
    throw Error("DM unavailable");
  });
  await execute(async () => false);
  expect(store.undelivered()).toEqual([]);
});

test("a non-owner cannot ask for approval or dispatch", async () => {
  let called = false;
  await execute(async () => {
    called = true;
    return true;
  }, "another");
  expect(called).toBe(false);
  expect(store.undelivered()).toEqual([]);
});

test("stopping a turn or revoking owner access invalidates an in-flight approval", async () => {
  const controller = new AbortController();
  await execute(
    async () => {
      controller.abort();
      return true;
    },
    "owner",
    controller.signal,
  );
  await execute(async () => {
    config.principals = {};
    return true;
  });
  expect(store.undelivered()).toEqual([]);
});

test("status and continuation only target the owner's last completed task in this conversation", async () => {
  await execute(async () => true);
  const task = store.undelivered()[0];
  store.update(task.id, { status: "completed", threadId: "original", result: "private body" });
  const status = { action: "status" };
  const follow = { action: "follow_up", instructions: "Try the other approach", threadId: "unrelated" };
  const result = await execute(undefined, "owner", undefined, status);
  expect(result.content).toContain("completed");
  expect(result.content).not.toContain("private body");
  expect(result.content).not.toContain("original");
  expect((await execute(undefined, "owner", undefined, status, "elsewhere")).content).toContain("No owner task");
  expect((await execute(undefined, "other", undefined, status)).content).toContain("owner-only");
  let previews = 0;
  const confirm = async (req: LocalTaskApproval) => {
    previews++;
    expect(req.followUp).toBe(true);
    return true;
  };
  await execute(confirm, "other", undefined, follow);
  await execute(confirm, "owner", undefined, follow, "elsewhere");
  await execute(confirm, "owner", undefined, { ...follow, project: "another" });
  expect(previews).toBe(0);
  await execute(confirm, "owner", undefined, follow);
  await execute(confirm, "owner", undefined, follow);
  expect(previews).toBe(1);
  expect(store.undelivered()[0]).toMatchObject({
    project: "infra",
    threadId: "original",
    originConversationId: "thread",
  });
});
