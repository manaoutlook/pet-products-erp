import type { StockSyncRunResult } from "@/hooks/use-website-sync";

/** Long enough for a full WooCommerce refusal, short enough to keep the toast readable. */
const MAX_REASON_CHARS = 400;

function clip(text: string): string {
  return text.length > MAX_REASON_CHARS ? `${text.slice(0, MAX_REASON_CHARS - 1)}…` : text;
}

/**
 * The toast text for a finished stock sync.
 *
 * AI Agent Note - "why" belongs in the toast, not only in the history:
 * The server already answers every refused line with its reason (`failures`), but the toast used to
 * show only `Sent 0 of 57 product(s), 57 failed. (46s)` - a red box that names no cause. An operator
 * had to open Sync history and click the run to learn the shop had timed out. So the first reason
 * rides along with the summary. A batch either succeeds or fails as a whole (see `runBatch` in
 * `server/woocommerce/sync.ts`), so every line usually carries the same text: it is printed once
 * instead of 57 times.
 */
export function formatRunDescription(result: StockSyncRunResult): string {
  const head = `${result.message} (${Math.round(result.durationMs / 1000)}s)`;
  const first = result.failures[0];
  if (!first) return head;

  const sharedReason = result.failures.every((failure) => failure.message === first.message);
  return `${head} ${clip(sharedReason ? first.message : `${first.sku}: ${first.message}`)}`;
}
