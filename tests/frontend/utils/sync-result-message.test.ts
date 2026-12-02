import { describe, expect, it } from "vitest";
import { formatRunDescription } from "@/lib/sync-result-message";
import type { StockSyncRunResult } from "@/hooks/use-website-sync";

/**
 * What the red toast says when a stock sync is refused.
 *
 * The production failure that motivated this: 57 of 57 lines failed in 46s (a WooCommerce batch
 * that timed out on all three attempts) and the toast only said "Sent 0 of 57 product(s), 57
 * failed." - so the operator had to open Sync history to learn the shop was unreachable. The
 * reason is already in `failures`; it just has to reach the toast.
 */

function run(overrides: Partial<StockSyncRunResult> = {}): StockSyncRunResult {
  return {
    runId: 12,
    channelId: 3,
    channelName: "b2b.smartlife-vn.com",
    status: "failed",
    mode: "all",
    totals: {
      planned: 57,
      succeeded: 0,
      failed: 57,
      skipped: 0,
      unchanged: 0,
      notTracking: 0,
    },
    message: "Sent 0 of 57 product(s), 57 failed.",
    durationMs: 46_400,
    failures: [
      {
        sku: "MB-PM-26A001",
        message: "Could not reach https://b2b.smartlife-vn.com: The operation was aborted due to timeout",
      },
    ],
    ...overrides,
  };
}

describe("formatRunDescription", () => {
  it("keeps the summary and its duration", () => {
    expect(formatRunDescription(run({ failures: [] }))).toBe(
      "Sent 0 of 57 product(s), 57 failed. (46s)",
    );
  });

  it("adds the reason a batch was refused, which the summary cannot carry", () => {
    const text = formatRunDescription(run());

    expect(text).toContain("Sent 0 of 57 product(s), 57 failed. (46s)");
    expect(text).toContain("The operation was aborted due to timeout");
    // A batch fails as a whole, so repeating the same sentence per line would bury it.
    expect(text).toContain("Could not reach https://b2b.smartlife-vn.com");
    expect(text.match(/Could not reach/g)).toHaveLength(1);
  });

  it("names the SKU when the lines failed for different reasons", () => {
    const text = formatRunDescription(
      run({
        failures: [
          { sku: "MB-PM-26A001", message: "Invalid product ID." },
          { sku: "PC-RNHT-26A001", message: "Out of stock is invalid." },
        ],
      }),
    );

    expect(text).toContain("MB-PM-26A001: Invalid product ID.");
    // Only the first reason - the rest are in Sync history.
    expect(text).not.toContain("Out of stock is invalid.");
  });

  it("trims a long refusal so the toast cannot grow without bound", () => {
    const text = formatRunDescription(
      run({ failures: [{ sku: "MB-PM-26A001", message: "x".repeat(900) }] }),
    );

    expect(text.length).toBeLessThan(500);
    expect(text.endsWith("…")).toBe(true);
  });
});
