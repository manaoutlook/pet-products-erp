/**
 * The app version: one number for the whole product, shared by the release tool, the server
 * and the browser.
 *
 * Where the number lives: `package.json` -> `version`. It is the only place a human edits;
 * `scripts/version.ts` bumps it (and `package-lock.json`, which repeats it twice) at deploy
 * time and tags the commit `v<version>`.
 *
 * AI Agent Note - why the version is NOT an environment variable, while APP_ENV is
 * (`shared/environment.ts`): the two questions are different. APP_ENV answers "which box am I
 * on?" and must come from the server's own `.env`, because the same build serves staging and
 * production. The version answers "which code is this?", and it must be the SAME in every
 * environment - a staging box running v1.0.7 next to a production box running v1.0.6 is the
 * bug this file exists to make visible. So it travels with the code (package.json), not with
 * the machine, and a deploy reuses the version already tagged on the commit instead of
 * inventing a new one. That is what keeps the environments equal:
 *
 *   staging deploys commit X  -> not tagged yet -> bump to 1.0.7, tag, push
 *   production deploys commit X -> already tagged v1.0.7 -> reuse it, no second bump
 *
 * Framework-free on purpose: imported by `scripts/version.ts` (node), `server/` (tsx/esbuild)
 * and `client/` (Vite).
 */

/** Prefix of the git tag that marks a released commit: `v1.0.7`. */
export const VERSION_TAG_PREFIX = "v";

/** How much of the version a release moves. Deploys use `patch`. */
export type ReleaseLevel = "major" | "minor" | "patch";

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  /** Everything after `-`, e.g. `beta.2`; `null` for a plain release. */
  prerelease: string | null;
}

/**
 * Semver, without the dependency. Build metadata (`+sha`) is accepted and dropped, because
 * two builds of the same version must still compare equal.
 */
const SEMVER_PATTERN =
  /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

/** `"1.0.0"` -> `{ major: 1, minor: 0, patch: 0, prerelease: null }`; garbage -> `null`. */
export function parseVersion(value: unknown): ParsedVersion | null {
  if (typeof value !== "string") return null;
  const match = SEMVER_PATTERN.exec(value.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  };
}

/** Would `package.json`'s `version` field be usable as a release number? */
export function isVersion(value: unknown): boolean {
  return parseVersion(value) !== null;
}

/**
 * The next version for a release.
 *
 * A prerelease (`1.2.0-beta.1`) publishes as its plain version on a patch bump - the
 * pre-release was never shipped, so `1.2.0` is the next thing customers can receive.
 * Throws on an unparsable input: a deploy that cannot compute the next version must stop,
 * not guess one (`0.0.0` in production is a worse lie than a failed deploy).
 */
export function nextVersion(current: string, level: ReleaseLevel = "patch"): string {
  const parsed = parseVersion(current);
  if (!parsed) {
    throw new Error(`Cannot compute the next version: "${current}" is not a version`);
  }
  if (level === "major") return `${parsed.major + 1}.0.0`;
  if (level === "minor") return `${parsed.major}.${parsed.minor + 1}.0`;
  if (parsed.prerelease) return `${parsed.major}.${parsed.minor}.${parsed.patch}`;
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
}

/** `"1.0.7"` -> `"v1.0.7"`. Empty/invalid input is returned unchanged, so nothing renders "vundefined". */
export function formatVersion(version: string | null | undefined): string {
  if (!version) return "";
  const trimmed = version.trim();
  return trimmed ? `${VERSION_TAG_PREFIX}${trimmed}` : "";
}

/** Human sentence for a support call: `v1.0.7`. */
export function describeVersion(version: string | null | undefined): string {
  return formatVersion(version) || "unknown version";
}

/**
 * Semver ordering: negative when `a` is older, 0 when equal, positive when `a` is newer.
 * A prerelease sorts before its release (`1.0.0-beta.1` < `1.0.0`), as semver requires.
 * Throws on unparsable input, so a comparison in a deploy check cannot silently pass.
 */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) {
    throw new Error(`Cannot compare "${a}" with "${b}": not versions`);
  }

  const numeric =
    left.major - right.major || left.minor - right.minor || left.patch - right.patch;
  if (numeric !== 0) return numeric;

  if (left.prerelease === right.prerelease) return 0;
  if (left.prerelease === null) return 1;
  if (right.prerelease === null) return -1;
  return left.prerelease.localeCompare(right.prerelease);
}
