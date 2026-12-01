import { useEnvironment } from "@/hooks/use-environment";
import { cn } from "@/lib/utils";
import { formatVersion } from "@shared/version";

/**
 * The release the server is running: `v1.0.7`.
 *
 * Rendered next to the environment badge (every screen, through `MainLayout`) and under the
 * login card. Both read `GET /api/environment`, so the answer comes from the server that is
 * actually serving the page, not from the bundle - the same reason the environment badge does
 * (see `shared/environment.ts`).
 *
 * The value itself is bumped by the deployment (`scripts/version.ts`), one release per commit,
 * so staging and production show the same number. A support call that starts with "what version
 * are you on?" can therefore be answered off a screenshot.
 *
 * Nothing renders until the server has answered, and nothing renders if it reports no version:
 * an empty `v` is worse than no version at all.
 */
export function AppVersion({ className }: { className?: string }) {
  const { version, isLoading } = useEnvironment();

  if (isLoading || !version) return null;

  return (
    <span
      data-testid="app-version"
      title={`Release ${formatVersion(version)}`}
      className={cn("font-mono text-caption text-muted-foreground", className)}
    >
      {formatVersion(version)}
    </span>
  );
}
