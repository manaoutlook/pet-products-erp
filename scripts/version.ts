#!/usr/bin/env tsx
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareVersions,
  formatVersion,
  isVersion,
  nextVersion,
  type ReleaseLevel,
} from "../shared/version";

/**
 * The release tool: one version number, bumped by the deployment itself.
 *
 * Usage
 *   npm run version:show                                  # print 1.0.7
 *   npm run version:bump -- patch                         # bump files only (no commit)
 *   npm run version:release -- --env staging              # deploy-time: bump + commit + tag + push
 *   npm run version:compare -- <url-a> <url-b>            # must print the same version twice
 *
 * Why the bump happens inside the deploy
 * `package.json` is the single source of truth and a git tag `v<version>` marks the commit that
 * carries it. A deploy of an untagged commit is a new release, so it bumps the patch version,
 * commits that single-file change and pushes commit + tag. A deploy of an already tagged commit
 * is the SAME release - staging and production run identical code - so it reuses the version and
 * bumps nothing. That asymmetry is the whole mechanism: the version changes when the code
 * changes, and never because a second environment deployed the same code. Both boxes therefore
 * answer the same `GET /api/version`.
 *
 * AI Agent Note - do not "simplify" this into a bump on every deploy. Two environments deployed
 * from one commit must agree; a counter that increments per deploy would leave production on
 * 1.0.8 while staging says 1.0.7, which is exactly what a version number is meant to rule out.
 *
 * AI Agent Note - the push is not optional. A version that only one box knows about makes the
 * next deploy bump again from the old number (`git reset --hard origin/main` discards the local
 * commit), so the release would silently drift. If the push fails the deploy aborts before it
 * touches the running app, and the message says how to finish by hand.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_JSON = path.join(repoRoot, "package.json");
const PACKAGE_LOCK = path.join(repoRoot, "package-lock.json");

/** Commit identity used when the box has none configured (a fresh `deploy` user on the VPS). */
const RELEASE_AUTHOR = { name: "SmartERP deploy", email: "deploy@smart-erp.local" };

interface GitOptions {
  allowFailure?: boolean;
}

function git(args: string[], { allowFailure = false }: GitOptions = {}): string | null {
  try {
    return execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    if (!allowFailure) {
      const stderr = (error as { stderr?: Buffer | string }).stderr;
      const detail = typeof stderr === "string" ? stderr : stderr?.toString("utf8") ?? "";
      throw new Error(`git ${args.join(" ")} failed${detail ? `: ${detail.trim()}` : ""}`);
    }
    return null;
  }
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

function writeJson(file: string, value: unknown): void {
  // 2 spaces + trailing newline: the shape both files already have, so the release commit is a
  // one-line diff instead of a whole-file reformat.
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/** The version the checkout currently declares. */
function readVersion(): string {
  const pkg = readJson(PACKAGE_JSON);
  const version = pkg.version;
  if (!isVersion(version)) {
    throw new Error(`${PACKAGE_JSON} has no usable "version" (found ${JSON.stringify(version)})`);
  }
  return version as string;
}

/**
 * Write a version into `package.json` and both places `package-lock.json` repeats it - the root
 * `version` and `packages[""].version`. npm reads the lockfile's copy on `npm ci`, and a stale
 * one makes the two files disagree the moment the next dependency is installed.
 */
function writeVersion(version: string): void {
  const pkg = readJson(PACKAGE_JSON);
  pkg.version = version;
  writeJson(PACKAGE_JSON, pkg);

  const lock = readJson(PACKAGE_LOCK) as {
    version?: unknown;
    packages?: Record<string, { version?: unknown }>;
  };
  lock.version = version;
  if (lock.packages?.[""]) lock.packages[""].version = version;
  writeJson(PACKAGE_LOCK, lock);
}

function isGitCheckout(): boolean {
  return git(["rev-parse", "--is-inside-work-tree"], { allowFailure: true }) === "true";
}

function tagsAtHead(): string[] {
  const out = git(["tag", "--points-at", "HEAD"], { allowFailure: true });
  return out ? out.split("\n").map((tag) => tag.trim()).filter(Boolean) : [];
}

function currentBranch(): string {
  return git(["rev-parse", "--abbrev-ref", "HEAD"], { allowFailure: true }) ?? "HEAD";
}

function assertCleanTree(): void {
  // Tracked files only: `git add -- package.json package-lock.json` cannot pick up an untracked
  // file, and a stray spreadsheet or dump on a server must not block every deploy. A modified
  // tracked file still blocks, because the bump commit would then be mixed with someone's edit.
  const dirty = git(["status", "--porcelain", "--untracked-files=no"]);
  if (dirty) {
    throw new Error(
      "The working tree has uncommitted changes to tracked files. A release commit must contain " +
        `only the version bump; commit or stash these first:\n${dirty}`,
    );
  }
}

/** `git -c ...` identity, only for the fields this box has not configured. */
function identityArgs(): string[] {
  const args: string[] = [];
  if (!git(["config", "user.name"], { allowFailure: true })) {
    args.push("-c", `user.name=${RELEASE_AUTHOR.name}`);
  }
  if (!git(["config", "user.email"], { allowFailure: true })) {
    args.push("-c", `user.email=${RELEASE_AUTHOR.email}`);
  }
  return args;
}

interface ReleaseOptions {
  environment: string;
  level: ReleaseLevel;
  /** Where the release commit and tag are pushed. Defaults to the branch that is checked out. */
  branch?: string;
}

/**
 * Deploy-time entry point. Returns the version this deployment runs.
 *
 * `environment` only labels the commit/tag message (and the log lines); it deliberately does not
 * influence the number, so two environments deploying the same commit cannot disagree.
 */
function release({ environment, level, branch: branchOverride }: ReleaseOptions): string {
  if (!isGitCheckout()) {
    throw new Error(
      `${repoRoot} is not a git checkout, so a release cannot be tagged or pushed. ` +
        "Deploy a clone of the repository instead.",
    );
  }

  const current = readVersion();
  const alreadyReleased = tagsAtHead().includes(formatVersion(current));

  if (alreadyReleased) {
    console.log(
      `[version] ${formatVersion(current)} is already released for this commit - ` +
        `${environment} runs the same version as every other environment (no bump).`,
    );
    return current;
  }

  assertCleanTree();

  const branch = branchOverride?.trim() || currentBranch();
  if (branch === "HEAD") {
    throw new Error(
      "HEAD is detached, so the release commit could not be pushed. Check out a branch and re-run.",
    );
  }

  const next = nextVersion(current, level);
  const tag = formatVersion(next);

  // A previous attempt may have created this tag locally and then failed to push. What matters is
  // whether origin already knows the tag: if it does, this checkout is behind and bumping again
  // would re-use a number that already belongs to different code.
  const tagOnOrigin = git(["ls-remote", "--tags", "origin", `refs/tags/${tag}`], {
    allowFailure: true,
  });
  if (tagOnOrigin) {
    throw new Error(
      `origin already has ${tag}, but this commit does not carry it - this checkout is behind. ` +
        `Run \`git fetch --tags && git reset --hard origin/${branch}\` and deploy again.`,
    );
  }

  writeVersion(next);
  git(["add", "--", "package.json", "package-lock.json"]);
  git([
    ...identityArgs(),
    "commit",
    "--no-verify",
    "-m",
    `chore(release): ${tag}`,
    "-m",
    `Deployed to ${environment} by scripts/version.ts.`,
  ]);
  // `-f`: a tag left over from an aborted attempt (never pushed - checked above) is replaced.
  git([...identityArgs(), "tag", "-f", "-a", tag, "-m", `Release ${tag} (${environment})`]);

  try {
    git(["push", "origin", `HEAD:refs/heads/${branch}`]);
    git(["push", "origin", `refs/tags/${tag}`]);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${detail}\n\n` +
        `The bump commit and the ${tag} tag exist in this checkout but NOT on origin, so a deploy ` +
        "now would leave the other environment on a different version. Deploy aborted before " +
        "building anything.\n" +
        "Finish from a checkout that may push, then re-run the deploy (it will find the tag and " +
        "reuse the version):\n" +
        `  git push origin HEAD:refs/heads/${branch} && git push origin refs/tags/${tag}`,
    );
  }

  console.log(`[version] released ${tag} for ${environment} (was ${formatVersion(current)})`);
  return next;
}

interface RemoteVersion {
  url: string;
  version: string | null;
  environment: string | null;
  error: string | null;
}

async function fetchVersion(rawUrl: string): Promise<RemoteVersion> {
  const base = rawUrl.replace(/\/+$/, "");
  const url = `${base}/api/version`;
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      return { url: base, version: null, environment: null, error: `HTTP ${response.status}` };
    }
    const body = (await response.json()) as { version?: unknown; environment?: unknown };
    return {
      url: base,
      version: typeof body.version === "string" ? body.version : null,
      environment: typeof body.environment === "string" ? body.environment : null,
      error: null,
    };
  } catch (error) {
    return {
      url: base,
      version: null,
      environment: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * `version:compare <url-a> <url-b>` - the acceptance check for "all environments are on the same
 * version". Exits 1 on any difference (including a box that never deployed or is unreachable),
 * so it can gate a release without a human reading the output.
 */
async function compare(urls: string[]): Promise<number> {
  if (urls.length !== 2) {
    console.error("usage: npm run version:compare -- <url-a> <url-b>");
    return 2;
  }

  const [a, b] = await Promise.all(urls.map(fetchVersion));

  for (const side of [a, b]) {
    const label = side.environment ?? "unknown environment";
    const version = side.version ? formatVersion(side.version) : side.error ?? "no version";
    console.log(`${side.url.padEnd(40)} ${label.padEnd(12)} ${version}`);
  }

  if (!a.version || !b.version) {
    console.error("\nFAILED: could not read a version from both environments.");
    return 1;
  }

  if (compareVersions(a.version, b.version) !== 0) {
    console.error(
      `\nFAILED: ${a.url} is on ${formatVersion(a.version)} but ${b.url} is on ` +
        `${formatVersion(b.version)}. Deploy both from the same commit.`,
    );
    return 1;
  }

  console.log(`\nOK: both environments are on ${formatVersion(a.version)}.`);
  return 0;
}

function usage(): void {
  console.log(
    [
      "Usage:",
      "  npm run version:show",
      "  npm run version:bump -- [patch|minor|major]",
      "  npm run version:release -- --env <staging|production> [--level patch|minor|major] [--branch main]",
      "  npm run version:compare -- <url-a> <url-b>",
    ].join("\n"),
  );
}

/** `--flag value` / `--flag=value` / `--switch`, without a dependency. */
function readFlag(args: string[], name: string): string | boolean | undefined {
  const withValue = args.find((arg) => arg.startsWith(`--${name}=`));
  if (withValue) return withValue.slice(name.length + 3);
  const index = args.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const next = args[index + 1];
  return next && !next.startsWith("--") ? next : true;
}

async function main(argv: string[]): Promise<number> {
  const [command = "show", ...rest] = argv;

  switch (command) {
    case "show": {
      console.log(readVersion());
      return 0;
    }

    case "bump": {
      const level = (rest[0] ?? "patch") as ReleaseLevel;
      const current = readVersion();
      const next = nextVersion(current, level);
      writeVersion(next);
      console.log(`${formatVersion(current)} -> ${formatVersion(next)} (not committed)`);
      return 0;
    }

    case "release": {
      const rawEnvironment = readFlag(rest, "env");
      const environment = typeof rawEnvironment === "string" ? rawEnvironment : "unknown";
      const rawLevel = readFlag(rest, "level");
      const level = (typeof rawLevel === "string" ? rawLevel : "patch") as ReleaseLevel;
      const rawBranch = readFlag(rest, "branch");
      const branch = typeof rawBranch === "string" ? rawBranch : undefined;

      if (!["patch", "minor", "major"].includes(level)) {
        console.error(`Unknown --level ${level}; expected patch, minor or major.`);
        return 2;
      }

      release({ environment, level, branch });
      return 0;
    }

    case "compare":
      return compare(rest.filter((arg) => !arg.startsWith("--")));

    case "help":
    case "--help":
    case "-h":
      usage();
      return 0;

    default:
      console.error(`Unknown command "${command}".`);
      usage();
      return 2;
  }
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(`[version] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
