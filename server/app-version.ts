import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The version this process is running, read from `package.json`.
 *
 * Read at runtime rather than baked in at build time for the same reason the code lives in
 * `package.json`: the answer must describe the code on disk, not "whatever the bundler saw".
 * `scripts/version.ts` rewrites `package.json` before `npm run build`, so the two agree anyway;
 * reading it here also keeps `GET /api/version` correct for a hand-run `npm run dev`.
 *
 * `import.meta.url` resolves to `server/app-version.ts` under tsx and to `dist/index.js` when
 * bundled by esbuild, and `..` from either is the repository root - the only directory that
 * holds the deployed `package.json`. That is why this is not `process.cwd()`: a service started
 * from `/` (systemd without WorkingDirectory) would otherwise report `0.0.0`.
 */
const here = path.dirname(fileURLToPath(import.meta.url));

/** Used when package.json cannot be read. Never a number that could be mistaken for a release. */
export const UNKNOWN_VERSION = "0.0.0";

/** Absolute path of the `package.json` this process belongs to. */
export function packageJsonPath(): string {
  return path.resolve(here, "..", "package.json");
}

/**
 * The `version` field of a package.json, or `UNKNOWN_VERSION`.
 *
 * Never throws: a server that cannot read its own version must still start and serve. A wrong
 * version label is a support annoyance; a boot failure because of a label is an outage.
 */
export function readVersionFromPackageJson(file: string = packageJsonPath()): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    const version = (parsed as { version?: unknown } | null)?.version;
    if (typeof version === "string" && version.trim() !== "") return version.trim();
    return UNKNOWN_VERSION;
  } catch {
    return UNKNOWN_VERSION;
  }
}

let cachedVersion: string | null = null;

/** The version for this process. Read once: the file cannot change under a running build. */
export function appVersion(): string {
  if (cachedVersion === null) cachedVersion = readVersionFromPackageJson();
  return cachedVersion;
}

/** Test-only: forget the cached value so a rewritten package.json is re-read. */
export function resetAppVersionCache(): void {
  cachedVersion = null;
}
