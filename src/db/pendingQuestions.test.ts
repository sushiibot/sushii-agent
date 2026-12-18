import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { applySchema } from "./index.ts";
import { savePendingQuestion, loadPendingQuestion } from "./pendingQuestions.ts";
import { pendingQuestions } from "./schema.ts";

test("replacing a question persists only its new Discord message binding", () => {
  const db = new Database(":memory:");
  try {
    const orm = applySchema(db);
    const question = { threadId: "thread", question: "Which?", triggeredByUserId: "alex", createdAt: 123 };
    orm.insert(pendingQuestions).values({ ...question, choices: '["old"]' }).run();
    expect(loadPendingQuestion("thread", orm)?.messageId).toBeUndefined();
    for (const messageId of ["first", "second"]) {
      const record = { ...question, choices: ["yes", "no"], messageId };
      savePendingQuestion(record, orm);
      expect(loadPendingQuestion("thread", orm)).toEqual(record);
    }
  } finally {
    db.close();
  }
});
