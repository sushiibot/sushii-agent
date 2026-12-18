// Parity tests: the NEW buttonIds constants must match the golden literal values
// pinned in characterization/buttonIds.characterization.test.ts.
import { describe, expect, test } from "bun:test";
import { ASK_BTN_PREFIX, FEEDBACK_BTN_PREFIX, STOP_BTN_PREFIX } from "./buttonIds.ts";
import { SA_BTN_PREFIX } from "./actions/types.ts";

describe("button customId prefix constants", () => {
  test("prefixes", () => {
    expect(STOP_BTN_PREFIX).toBe("stop:");
    expect(ASK_BTN_PREFIX).toBe("agq:");
    expect(FEEDBACK_BTN_PREFIX).toBe("fb:");
    expect(SA_BTN_PREFIX).toBe("sa:");
  });
});

describe("composed customId golden values", () => {
  const threadId = "999999999999999999";

  test("stop button: stop:{threadId}", () => {
    expect(`${STOP_BTN_PREFIX}${threadId}`).toBe("stop:999999999999999999");
  });

  test("ask_question button: agq:{threadId}:{choiceIndex}", () => {
    expect(`${ASK_BTN_PREFIX}${threadId}:0`).toBe("agq:999999999999999999:0");
    expect(`${ASK_BTN_PREFIX}${threadId}:2`).toBe("agq:999999999999999999:2");
  });

  test("feedback buttons: fb:{threadId}:{up|down}", () => {
    expect(`${FEEDBACK_BTN_PREFIX}${threadId}:up`).toBe("fb:999999999999999999:up");
    expect(`${FEEDBACK_BTN_PREFIX}${threadId}:down`).toBe("fb:999999999999999999:down");
  });

  test("server-actions approval buttons: sa:{approvalId}:{approve|reject|details}", () => {
    const approvalId = "abc123defg";
    expect(`${SA_BTN_PREFIX}${approvalId}:approve`).toBe("sa:abc123defg:approve");
    expect(`${SA_BTN_PREFIX}${approvalId}:reject`).toBe("sa:abc123defg:reject");
    expect(`${SA_BTN_PREFIX}${approvalId}:details`).toBe("sa:abc123defg:details");
  });
});
