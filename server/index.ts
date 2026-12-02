import "dotenv/config";
import net from "node:net";
import { sql } from "drizzle-orm";
import { db } from "@db";
import express from "express";
import helmet from "helmet";
import path from "node:path";
import { registerRoutes } from "./routes";
import { ensureVatCompanySeeds } from "./routes/vat-companies";
import { resyncUnsignedDeliveredOrders } from "./sales-orders";
import { setupVite, serveStatic, log } from "./vite";
import { errorHandler } from "./error-handler";
import { apiLimiter } from "./rate-limit";
import { APP_ENV_VAR, environmentInfo } from "@shared/environment";
import { appVersion } from "./app-version";
import { registerVersionRoutes } from "./version-routes";
import { formatDependencyProblems, verifyRuntimeDependencies } from "./dependencies";

// `tsx watch` and `node dist/index.js` both end silently when the process dies
// from an unhandled error, and under `tsx watch` the supervisor then just sits
// there with no child (it only restarts on a file change), which looks like
// "the dev server vanished". Log the reason and keep the default crash
// behaviour so the failure is visible in the terminal instead of mysterious.
if (process.env.NODE_ENV !== "test") {
  process.on("unhandledRejection", (reason) => {
    console.error("[fatal] Unhandled promise rejection:", reason);
    process.exit(1);
  });
  process.on("uncaughtException", (err) => {
    console.error("[fatal] Uncaught exception:", err);
    process.exit(1);
  });
}

export const app = express();
// Security headers. CSP is disabled on purpose: the Vite dev server injects inline
// scripts/HMR code and Recharts renders inline styles, so a strict policy here would
// break the app in development and in production builds alike. Every other helmet
// default (nosniff, frameguard, referrer-policy, HSTS in production) is kept.
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
}));
// Bulk product import posts parsed spreadsheet rows as JSON, which can be far
// larger than the 100kb default (a 1000 row file is several hundred KB).
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: false, limit: "10mb" }));

// Product pictures are written to disk by POST /api/products/images
// (server/product-images.ts) and referenced by a short URL, so the directory has
// to be publicly readable. Registered before the Vite/static catch-all so a
// request for /uploads/... never falls through to index.html.
app.use(
  "/uploads",
  express.static(path.resolve(process.cwd(), "uploads"), {
    maxAge: "7d",
    fallthrough: true,
  })
);

// Coarse per-IP ceiling for the whole API, before any route does work. Login has
// its own tighter limiter (server/rate-limit.ts) on top of this one.
app.use(apiLimiter);

// Liveness/readiness probe for hosting platforms and uptime monitors. It is
// registered before the Vite/static catch-all so it always answers with JSON,
// and it verifies the database because a boot with a bad DATABASE_URL looks
// "up" otherwise (static assets still serve, every API call fails).
app.get("/api/health", async (_req, res) => {
  try {
    await db.execute(sql`select 1`);
    // `version` so `check_prod.sh` / `deploy-server.sh` print the release that is actually
    // running, from the same response they already parse.
    res.json({ status: "ok", db: "up", uptime: process.uptime(), version: appVersion() });
  } catch (error) {
    res.status(503).json({
      status: "error",
      db: "down",
      message: error instanceof Error ? error.message : String(error),
      version: appVersion(),
    });
  }
});

// Which deployment is answering? Answers the corner badge and the login banner.
//
// AI Agent Note: unauthenticated on purpose - the login screen has to show it before
// any session exists - and read from this process's own `.env` rather than from the
// build, because the same `dist/` is deployed to staging and to production.
// `host` is the Host header nginx forwarded, so the answer shows the address the user
// actually typed (`localhost:5002` and `erp.smartlife-vn.com` cannot be confused).
// An unset/typo'd APP_ENV answers `unknown`; the client renders that as a red badge
// rather than assuming this is production.
app.get("/api/environment", (req, res) => {
  const info = environmentInfo(process.env[APP_ENV_VAR]);
  res.json({
    environment: info.name,
    host: req.get("host") ?? null,
    nodeEnv: process.env.NODE_ENV ?? null,
    // The release this process is running. Travels with the code, not with `.env`, so staging
    // and production deployed from the same commit answer the same value - `npm run
    // version:compare -- <staging-url> <production-url>` is the check for that.
    version: appVersion(),
  });
});

// `GET /api/version` on its own, for monitors and the deploy scripts that only need the number.
registerVersionRoutes(app);

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      // AI Agent Note: the body used to be captured and printed, which wrote
      // login payloads, permission blobs and full receipts (customer names,
      // phone numbers) into the terminal and any log shipper attached to it.
      // Method/path/status/duration is enough to debug a request.
      log(`${req.method} ${path} ${res.statusCode} in ${duration}ms`);
    }
  });

  next();
});

// Initialize routes and server instance
// We move this outside the async block so it runs when imported by tests
const server = registerRoutes(app);

// Error handling middleware - must stay the last app.use(...) registration.
app.use(errorHandler);

// Only start the server if not running in test mode
if (process.env.NODE_ENV !== 'test') {
  // AI Agent Note - refuse to serve a node_modules that cannot answer a POST.
  // A half-finished `npm ci` boots, passes /api/health (a GET), and then fails every body-parsing
  // request - production spent hours telling logins and the website sync "Cannot find module
  // '../encodings'". Exiting here turns that into a failed unit and one readable log line, and
  // `start_prod.sh` / the deploy health check report it instead of declaring the box "Up".
  const dependencyProblems = verifyRuntimeDependencies();
  if (dependencyProblems.length > 0) {
    console.error(`[boot] ${formatDependencyProblems(dependencyProblems)}`);
    process.exit(1);
  }

  (async () => {
    // The two licensed VAT companies (CI / HI) must exist before the first invoice is issued.
    // Migration 0022 seeds them, but a database built by `npm run db:push` has the table and no
    // rows - see server/routes/vat-companies.ts.
    await ensureVatCompanySeeds();

    // Orders closed under the old rule ("printing the note = delivered") were marked delivered
    // without the customer's signed copy. Re-derive them so the list matches the paperwork;
    // a failure here must not stop the server from starting.
    try {
      const repaired = await resyncUnsignedDeliveredOrders(db);
      if (repaired > 0) {
        log(`${repaired} delivered order(s) now await the customer's signature`);
      }
    } catch (error) {
      console.error("[boot] Could not re-check delivery signatures:", error);
    }

    // importantly only setup vite in development and after
    // setting up all the other routes so the catch-all route
    // doesn't interfere with the other routes
    if (app.get("env") === "development") {
      await setupVite(app, server);
    } else {
      serveStatic(app);
    }

    // Serve on $PORT (injected by most hosts), falling back to 5001 for local
    // runs. Probing a busy port lets local dev survive a leftover process, but
    // it must be done on a throwaway socket: re-listening on the same http.Server
    // stacks duplicate 'listening'/'error' listeners, so one process ended up
    // answering on two ports at once and the browser silently talked to a stale
    // instance (or to nothing) while the terminal still looked healthy.
    const PORT = Number(process.env.PORT) || 5001;
    const MAX_RETRIES = 3;

    const isPortFree = (port: number): Promise<boolean> =>
      new Promise((resolve) => {
        const probe = net.createServer();
        probe.unref();
        probe.once("error", () => resolve(false));
        probe.once("listening", () => probe.close(() => resolve(true)));
        probe.listen(port, "0.0.0.0");
      });

    const findFreePort = async (start: number, retries: number) => {
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        const candidate = start + attempt;
        if (await isPortFree(candidate)) return candidate;
        if (attempt < retries) {
          log(`Port ${candidate} is in use, trying port ${candidate + 1}...`);
        }
      }
      return null;
    };

    const port = await findFreePort(PORT, MAX_RETRIES);

    if (port === null) {
      log(
        `Failed to start server: ports ${PORT}-${PORT + MAX_RETRIES} are all in use. ` +
          `Stop the process holding port ${PORT} (e.g. \`lsof -ti:${PORT} | xargs kill\`) and restart.`,
      );
      process.exit(1);
    }

    server.once("listening", () => {
      log(`serving on port ${port}`);
    });
    server.once("error", (err: any) => {
      log(`Failed to start server: ${err.message}`);
      process.exit(1);
    });
    server.listen(port, "0.0.0.0");
  })();
}
