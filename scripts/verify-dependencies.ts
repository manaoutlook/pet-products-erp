import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatDependencyProblems, verifyRuntimeDependencies } from "../server/dependencies";

/**
 * `npm run deps:verify` - prove the installed node_modules can actually serve a request.
 *
 * Runs after `npm ci` in deploy.sh / deploy-server.sh and by hand on a box that looks up but
 * refuses to save anything ("Cannot find module '../encodings'"). Exits 1 with the repair command
 * when the tree is incomplete, so `set -e` stops a deploy before it restarts the service into that
 * state. See server/dependencies.ts for why a plain `npm ls` is not enough.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function main(): number {
  // Resolve from the repository root, exactly like the running server does.
  const problems = verifyRuntimeDependencies(createRequire(path.join(repoRoot, "package.json")));

  if (problems.length === 0) {
    console.log(`Dependencies: ok (${repoRoot}/node_modules)`);
    return 0;
  }

  console.error(formatDependencyProblems(problems));
  return 1;
}

process.exitCode = main();
