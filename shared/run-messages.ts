// The owner's messages to a crew run from its tab.

/** `POST /api/runs/:sessionId/message`. `steer` joins the running work after its current step; `followUp` waits for it to finish. */
export interface RunMessageRequest {
  text: string;
  mode?: "steer" | "followUp";
}

/**
 * What became of the message. `steer` and `followUp`: queued into the running run. `run`: the specialist keeps a session
 * for its chat and had finished, so the message started a new run in that session. `text` is what the session received.
 */
export interface RunMessageReceipt {
  sent: "steer" | "followUp" | "run";
  runId: string;
  text: string;
}
