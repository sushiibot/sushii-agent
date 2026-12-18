// Discord button customId prefixes. Byte-identical to the pre-cutover constants in
// agent/delivery.ts and modules/moderation/interactions.ts — Discord component
// interactions are matched by exact customId prefix, so these can't drift.

export const STOP_BTN_PREFIX = "stop:";
export const ASK_BTN_PREFIX = "agq:";
export const FEEDBACK_BTN_PREFIX = "fb:";
export const FEEDBACK_MODAL_PREFIX = "fbm:";
export const AUTOMOD_BTN_PREFIX = "amka:";
export const AUTOMOD_DEL_BTN_PREFIX = "amkd:";

// The same pending object is presented by the session, then persisted by the gateway.
// Bind the response to this exact Discord message, even when a newer prompt replaces it.
const prompts = new WeakMap<object, { id: string; createdTimestamp: number }>();
export function rememberPrompt(pending: object, message: { id: string; createdTimestamp: number }) {
  prompts.set(pending, { id: message.id, createdTimestamp: message.createdTimestamp });
}
export function presentedPrompt(pending: object) {
  return prompts.get(pending);
}
