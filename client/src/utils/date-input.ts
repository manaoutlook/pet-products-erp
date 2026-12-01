/**
 * Formatting helpers for `<input type="date">`.
 *
 * The browser's date input speaks local `yyyy-mm-dd`. Slicing an ISO/UTC string would show
 * the wrong day whenever the local zone is behind UTC (an order placed at 00:30 in Ho Chi
 * Minh is still the previous day in UTC), so every default has to come from the local parts
 * of a real Date.
 */

/** Local `yyyy-mm-dd` for a date input - never the UTC slice, which can slip a day. */
export function toDateInputValue(value: string | Date | null | undefined): string {
  const parsed = value ? new Date(value) : new Date();
  const safe = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  const month = String(safe.getMonth() + 1).padStart(2, "0");
  const day = String(safe.getDate()).padStart(2, "0");
  return `${safe.getFullYear()}-${month}-${day}`;
}

/**
 * Turn a `yyyy-mm-dd` from a date input into the instant to store, pinned to noon local
 * time so the printed/recorded day never slips to the day before across timezones.
 */
export function dateInputToIso(value: string): string {
  return new Date(`${value}T12:00:00`).toISOString();
}
