import { afterEach, describe, expect, it, vi } from "vitest";
import { WooCommerceClient } from "../../server/woocommerce/client";

/**
 * The WooCommerce call budget, and what a slow shop costs.
 *
 * b2b.smartlife-vn.com answers a one-row unauthenticated GET in ~2s (8s cold) because every REST
 * hit boots WordPress, so a 57-product `batch` write does not fit in the old hard-coded 15s: the
 * sync burned 3 x 15s and reported 57 failures with no cause. These tests pin the two halves of the
 * fix - `WOO_TIMEOUT_MS` decides the budget, and a timeout is retried once instead of three times.
 *
 * No network here: `fetch` is stubbed, and the AbortSignal.timeout rejection is reproduced with the
 * same DOMException name Node itself uses (`TimeoutError`).
 */

function timeoutError(): DOMException {
  return new DOMException("The operation was aborted due to timeout", "TimeoutError");
}

/** A fetch that always fails the way a stalled shop does. */
function stallingFetch() {
  const fetchMock = vi.fn(async () => {
    throw timeoutError();
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function client(): WooCommerceClient {
  return new WooCommerceClient({
    baseUrl: "https://b2b.smartlife-vn.com",
    consumerKey: "ck_test",
    consumerSecret: "cs_test",
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("WOO_TIMEOUT_MS", () => {
  it("is used as the per-call budget", async () => {
    vi.stubEnv("WOO_TIMEOUT_MS", "45000");
    stallingFetch();

    await expect(client().testConnection()).rejects.toThrow(/no answer within 45s/);
  });

  it("never drops below 5s, whatever the .env says", async () => {
    vi.stubEnv("WOO_TIMEOUT_MS", "200");
    stallingFetch();

    await expect(client().testConnection()).rejects.toThrow(/within 5s/);
  });

  it("is capped at 110s so a call cannot outlive the 120s nginx proxy on /", async () => {
    vi.stubEnv("WOO_TIMEOUT_MS", "600000");
    stallingFetch();

    await expect(client().testConnection()).rejects.toThrow(/within 110s/);
  });

  it("falls back to the 15s default when unset or nonsense", async () => {
    vi.stubEnv("WOO_TIMEOUT_MS", "not-a-number");
    stallingFetch();

    await expect(client().testConnection()).rejects.toThrow(/within 15s/);
  });
});

describe("retries", () => {
  it("gives a timeout one retry, not the full transport budget", async () => {
    vi.stubEnv("WOO_TIMEOUT_MS", "5000");
    const fetchMock = stallingFetch();

    await expect(client().testConnection()).rejects.toThrow(/WOO_TIMEOUT_MS/);
    // maxRetries is 2; a timeout must not spend all three attempts (3 x 15s was the 46s run).
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("still retries a dropped connection fully, because a blip is worth repeating", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(client().testConnection()).rejects.toThrow(/fetch failed/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("names the budget in the error the operator sees in the toast", async () => {
    vi.stubEnv("WOO_TIMEOUT_MS", "9000");
    stallingFetch();

    await expect(client().testConnection()).rejects.toThrow(
      "Could not reach https://b2b.smartlife-vn.com: no answer within 9s (raise WOO_TIMEOUT_MS if the shop is slow)",
    );
  });
});
