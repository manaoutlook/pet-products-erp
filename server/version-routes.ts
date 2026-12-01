import type { Express } from "express";
import { APP_ENV_VAR, environmentInfo } from "@shared/environment";
import { appVersion } from "./app-version";

/**
 * `GET /api/version` - which release is answering?
 *
 * Unauthenticated on purpose, like `/api/environment`: a monitor, the deploy script and the
 * login screen all need it before any session exists. Version is deliberately NOT part of
 * `APP_ENV` and is not read from the build: `scripts/version.ts` writes the number into
 * `package.json` and tags the commit, so every environment deployed from that commit reports
 * the same value (see `shared/version.ts`).
 *
 * `environment` is included so a single request answers both "which box?" and "which release?"
 * - that pair is what makes a mismatch visible: staging and production must show the same
 * `version`.
 */
export function registerVersionRoutes(app: Express): void {
  app.get("/api/version", (req, res) => {
    res.json({
      version: appVersion(),
      environment: environmentInfo(process.env[APP_ENV_VAR]).name,
      host: req.get("host") ?? null,
    });
  });
}
