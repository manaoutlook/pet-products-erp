import { createRequire } from "node:module";

/**
 * Is the installed `node_modules` able to serve a request at all?
 *
 * AI Agent Note - the failure this exists for:
 * A `npm ci` that dies half way (OOM, full disk, dropped connection) removes the old
 * `node_modules` first and only partly restores it. The server still boots, `/api/health` still
 * answers 200 (it is a GET with no body), and the site looks fine - but every POST fails while
 * body-parser decodes the body. Production spent hours answering login and the website sync with
 * `Cannot find module '../encodings'` (raised lazily by `iconv-lite`), and the deploy's health
 * check could not see it. Hence a real check, run before the process takes traffic and after
 * every `npm ci` (see `npm run deps:verify`, deploy.sh and deploy-server.sh).
 */

/** Modules without which no API request can be answered. Keep in step with package.json. */
export const REQUIRED_RUNTIME_MODULES = [
  "express",
  "body-parser",
  "raw-body",
  "iconv-lite",
  "drizzle-orm",
  "postgres",
] as const;

export interface DependencyProblem {
  module: string;
  reason: string;
}

/** Same shape as `createRequire(...)`; injectable so the check itself can be tested. */
export type ModuleLoader = (id: string) => unknown;

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Returns one entry per module that cannot be loaded - an empty array means the tree is usable.
 * Never throws: a broken install is data to report, not an exception to leak.
 */
export function verifyRuntimeDependencies(
  load: ModuleLoader = createRequire(import.meta.url)
): DependencyProblem[] {
  const problems: DependencyProblem[] = [];

  for (const name of REQUIRED_RUNTIME_MODULES) {
    try {
      load(name);
    } catch (error) {
      problems.push({ module: name, reason: reasonOf(error) });
    }
  }

  // `require("iconv-lite")` only loads lib/index.js; the codec tables under `encodings/` are
  // required the first time a body is decoded. A half-extracted install therefore passes a plain
  // require and still fails every POST, so decode something and let the lazy require happen here
  // instead of inside a customer's login.
  if (!problems.some((problem) => problem.module === "iconv-lite")) {
    try {
      const iconv = load("iconv-lite") as { decode(input: Buffer, encoding: string): string };
      const decoded = iconv.decode(Buffer.from("smart-erp", "utf8"), "utf-8");
      if (decoded !== "smart-erp") {
        throw new Error(`decoded "smart-erp" as "${decoded}"`);
      }
    } catch (error) {
      problems.push({ module: "iconv-lite", reason: reasonOf(error) });
    }
  }

  return problems;
}

/** The one command that repairs the failure this module detects. */
export const DEPENDENCY_REPAIR_COMMAND = "rm -rf node_modules && npm ci";

/** A single log/report block: what is broken, and what to run. */
export function formatDependencyProblems(problems: DependencyProblem[]): string {
  return [
    "The installed node_modules cannot serve a request.",
    ...problems.map((problem) => `  - ${problem.module}: ${problem.reason}`),
    `Repair with: ${DEPENDENCY_REPAIR_COMMAND}   (then re-check: npm run deps:verify)`,
  ].join("\n");
}
