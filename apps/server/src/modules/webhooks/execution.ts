import { HttpError } from "../../context.ts";
import { NotDeliveredError } from "../chat/engine.ts";
import { TurnInProgressError } from "../chat/store.ts";

/**
 * Runner errors that are raised before the bot's turn starts (engine `run`: the stop check, the
 * conversation lock, the archived and budget checks), so the bot cannot have called a tool. Only
 * these clear the execution fence. Any other error, including a generic 404 or 403 that a turn
 * can raise part-way through, leaves the outcome unknown.
 */
export function rejectedBeforeExecution(error: unknown): boolean {
  return error instanceof NotDeliveredError ||
    error instanceof TurnInProgressError ||
    (error instanceof HttpError && (error.code === "bot_archived" || error.code === "budget_exceeded"));
}
