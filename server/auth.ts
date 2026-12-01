import passport from "passport";
import { Strategy as LocalStrategy } from "passport-local";
import { type Express } from "express";
import session from "express-session";
import { DrizzleSessionStore } from "./session-store";
import { loginLimiter } from "./rate-limit";
import {
  databaseUnavailableBody,
  isDatabaseUnavailable,
} from "./db-errors";
import { scrypt, randomBytes, timingSafeEqual } from "crypto";
import { promisify } from "util";
import { users, roles } from "@db/schema";
import { db } from "@db";
import { eq } from "drizzle-orm";
import { changePasswordSchema, PASSWORD_POLICY_SUMMARY } from "@shared/password-policy";

const scryptAsync = promisify(scrypt);

interface Permission {
  create?: boolean;
  read?: boolean;
  update?: boolean;
  delete?: boolean;
}

interface Permissions {
  [key: string]: Permission;
}

declare global {
  namespace Express {
    interface User {
      id: number;
      username: string;
      role: {
        id: number;
        name: string;
        isSystemAdmin: boolean;
        hierarchyLevel: string;
        permissions: Permissions;
      };
    }
  }
}

// Improved crypto functions with better error handling and logging
export const crypto = {
  hash: async (password: string) => {
    try {
      if (!password) {
        throw new Error('Password is required');
      }

      const salt = randomBytes(16).toString("hex");

      const derivedKey = (await scryptAsync(password, salt, 64)) as Buffer;
      const hashedPassword = `${derivedKey.toString("hex")}.${salt}`;

      return hashedPassword;
    } catch (error) {
      console.error('Error in password hashing:', error instanceof Error ? error.message : 'unknown error');
      throw new Error('Failed to secure password. Please try again.');
    }
  },

  compare: async (suppliedPassword: string, storedPassword: string) => {
    try {
      // Validate inputs
      if (!suppliedPassword || !storedPassword) {
        throw new Error('Both supplied and stored passwords are required');
      }

      // Split stored password into hash and salt
      const [storedHash, salt] = storedPassword.split(".");
      if (!storedHash || !salt) {
        // Never log the stored value - it is the password hash and salt.
        console.error('Stored password has an unexpected format (expected "hash.salt")');
        throw new Error('Invalid stored password format');
      }

      const derivedKey = (await scryptAsync(suppliedPassword, salt, 64)) as Buffer;
      const suppliedHash = derivedKey.toString("hex");

      // Compare hashes using timing-safe comparison
      const storedBuffer = Buffer.from(storedHash, "hex");
      const suppliedBuffer = Buffer.from(suppliedHash, "hex");

      const isMatch = timingSafeEqual(storedBuffer, suppliedBuffer);

      return isMatch;
    } catch (error: any) {
      console.error('Error comparing passwords:', error instanceof Error ? error.message : 'unknown error');
      if (error.message === 'Invalid stored password format') {
        throw error;
      }
      throw new Error('Error verifying password. Please try again.');
    }
  },
};

export async function setupAdmin() {
  try {
    console.log('Setting up admin user...');

    // Create admin role if it doesn't exist
    const [adminRole] = await db
      .insert(roles)
      .values({
        name: 'admin',
        description: 'Administrator role with full access',
        isSystemAdmin: true,
        hierarchyLevel: 'admin',
        permissions: {
          products: { create: true, read: true, update: true, delete: true },
          orders: { create: true, read: true, update: true, delete: true },
          vatMargin: { create: true, read: true, update: true, delete: true },
          inventory: { create: true, read: true, update: true, delete: true },
          users: { create: true, read: true, update: true, delete: true },
          stores: { create: true, read: true, update: true, delete: true },
          masterData: { create: true, read: true, update: true, delete: true },
          companyProfile: { create: true, read: true, update: true, delete: true },
          vatCompanies: { create: true, read: true, update: true, delete: true },
          pos: { create: true, read: true, update: true, delete: true },
          receipts: { create: true, read: true, update: true, delete: true },
          finance: { create: true, read: true, update: true, delete: true },
          websiteSync: { create: true, read: true, update: true, delete: true },
        },
      })
      .onConflictDoNothing()
      .returning();

    // Get admin role ID
    const [role] = await db
      .select()
      .from(roles)
      .where(eq(roles.name, 'admin'))
      .limit(1);

    if (!role) {
      throw new Error('Failed to create or find admin role');
    }

    // Create admin user if it doesn't exist
    const [existingAdmin] = await db
      .select()
      .from(users)
      .where(eq(users.username, 'admin'))
      .limit(1);

    if (!existingAdmin) {
      const hashedPassword = await crypto.hash('admin123'); // Default password
      await db
        .insert(users)
        .values({
          username: 'admin',
          password: hashedPassword,
          roleId: role.id
        })
        .onConflictDoNothing();

      console.log('Admin user created successfully');
    }
  } catch (error) {
    console.error('Error setting up admin user:', error instanceof Error ? error.message : 'unknown error');
    throw error;
  }
}

/**
 * Session secret resolution.
 *
 * The previous hard-coded fallback was fine while the app only ran on Replit
 * (which injects REPL_ID), but on any other host that variable is undefined,
 * so every deployment would have signed session cookies with the same
 * publicly known string. Production therefore demands an explicit secret while
 * development keeps a stable default so `npm run dev` works out of the box.
 */
function resolveSessionSecret(): string {
  const secret = process.env.SESSION_SECRET || process.env.REPL_ID;
  if (secret) return secret;

  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "SESSION_SECRET must be set in production - sessions would otherwise be signed with a public default.",
    );
  }

  return "smart-erp-secret";
}

export function setupAuth(app: Express) {
  // `NODE_ENV=production` implies HTTPS, but a production build is also served
  // over plain HTTP on a LAN (e.g. http://192.168.1.10:5002) where browsers drop
  // Secure cookies and nobody can log in. COOKIE_SECURE=false keeps the cookie
  // working on HTTP; leave it unset (or true) behind a TLS-terminating proxy.
  const secureCookie =
    process.env.COOKIE_SECURE !== undefined
      ? process.env.COOKIE_SECURE === "true"
      : app.get("env") === "production";

  const sessionSettings: session.SessionOptions = {
    secret: resolveSessionSecret(),
    name: 'sid',
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: {
      httpOnly: true,
      secure: secureCookie,
      sameSite: 'lax',
      maxAge: 24 * 60 * 60 * 1000 // 24 hours
    },
    // AI Agent Note: sessions must outlive the process - a MemoryStore logged every
    // user out on each restart and could not be shared between instances.
    store: new DrizzleSessionStore({ ttlMs: 24 * 60 * 60 * 1000 }),
  };

  if (app.get("env") === "production") {
    app.set("trust proxy", 1);
  }

  app.use(session(sessionSettings));
  app.use(passport.initialize());
  app.use(passport.session());

  passport.use(
    new LocalStrategy(async (username, password, done) => {
      try {
        // Convert username to lowercase for consistency
        const normalizedUsername = username.toLowerCase();

        // Include role information in the login query
        const [user] = await db
          .select({
            id: users.id,
            username: users.username,
            password: users.password,
            role: {
              id: roles.id,
              name: roles.name,
              isSystemAdmin: roles.isSystemAdmin,
              hierarchyLevel: roles.hierarchyLevel,
              permissions: roles.permissions
            }
          })
          .from(users)
          .innerJoin(roles, eq(users.roleId, roles.id))
          .where(eq(users.username, normalizedUsername))
          .limit(1);

        if (!user) {
          return done(null, false, { message: "Invalid username or password" });
        }

        const isMatch = await crypto.compare(password, user.password);

        if (!isMatch) {
          return done(null, false, { message: "Invalid username or password" });
        }

        // Don't include password in the user object
        const { password: _, ...userWithoutPassword } = user;
        return done(null, userWithoutPassword as Express.User);
      } catch (err) {
        console.error('Login error:', err instanceof Error ? err.message : 'unknown error');
        return done(err);
      }
    })
  );

  passport.serializeUser((user, done) => {
    done(null, { id: user.id, username: user.username, role: user.role });
  });

  passport.deserializeUser(async (serializedUser: Express.User, done) => {
    try {
      // Include role information in deserialization query
      const [user] = await db
        .select({
          id: users.id,
          username: users.username,
          role: {
            id: roles.id,
            name: roles.name,
            isSystemAdmin: roles.isSystemAdmin,
            hierarchyLevel: roles.hierarchyLevel,
            permissions: roles.permissions
          }
        })
        .from(users)
        .innerJoin(roles, eq(users.roleId, roles.id))
        .where(eq(users.id, serializedUser.id))
        .limit(1);

      if (!user) {
        return done(new Error("User not found"));
      }

      done(null, user as Express.User);
    } catch (err) {
      console.error('Deserialization error:', err instanceof Error ? err.message : 'unknown error');
      done(err);
    }
  });

  app.post("/api/login", loginLimiter, (req, res, next) => {
    passport.authenticate("local", (err: any, user: Express.User | false, info: any) => {
      if (err) {
        // AI Agent Note: a dead database is not a server bug - the credential
        // query never ran. Answer 503 with the real reason instead of a generic
        // 500, otherwise a stopped Postgres reads as "wrong password" to the
        // person at the login screen and as an app crash to the operator.
        if (isDatabaseUnavailable(err)) {
          console.error('[auth] login unavailable: database unreachable:', err instanceof Error ? err.message : 'unknown error');
          return res.status(503).json(databaseUnavailableBody());
        }

        console.error('Login authentication error:', err instanceof Error ? err.message : 'unknown error');
        return res.status(500).json({
          message: "Internal server error",
          suggestion: "Please try again later. If the problem persists, contact support."
        });
      }

      if (!user) {
        // AI Agent Note: log only the attempted username. The reason ("username
        // not found" vs "incorrect password") must never reach the logs or the
        // client - it is a free account-enumeration oracle.
        console.warn('[auth] login failed for username:', req.body?.username);
        return res.status(400).json({
          message: "Invalid username or password",
          suggestion: "Please check your credentials and try again"
        });
      }

      req.logIn(user, (err) => {
        if (err) {
          // Sessions live in Postgres (server/session-store.ts), so a positive
          // credential check can still end here when the database drops.
          if (isDatabaseUnavailable(err)) {
            console.error('[auth] login unavailable: session store unreachable:', err instanceof Error ? err.message : 'unknown error');
            return res.status(503).json(databaseUnavailableBody());
          }

          console.error('Login session error:', err instanceof Error ? err.message : 'unknown error');
          return res.status(500).json({
            message: "Failed to create session",
            suggestion: "Please try again. If the problem persists, clear your browser cookies."
          });
        }

        console.log('[auth] login ok for user', user.id);

        return res.json({
          message: "Login successful",
          user: {
            id: user.id,
            username: user.username,
            role: user.role
          }
        });
      });
    })(req, res, next);
  });

  app.post("/api/logout", (req, res) => {
    req.logout((err) => {
      if (err) {
        return res.status(500).json({
          message: "Error during logout",
          suggestion: "Please try again"
        });
      }
      req.session.destroy((err) => {
        if (err) {
          return res.status(500).json({
            message: "Error clearing session",
            suggestion: "Please try again"
          });
        }
        res.json({ message: "Logout successful" });
      });
    });
  });

  app.get("/api/user", (req, res) => {
    if (req.isAuthenticated()) {
      const { id, username, role } = req.user;
      return res.json({ id, username, role });
    }
    res.status(401).json({
      message: "Not logged in",
      suggestion: "Please log in to access this resource"
    });
  });

  /**
   * Change your own password.
   *
   * AI Agent Note: this is the only password path available to a non-admin, and it is
   * deliberately not `PUT /api/users/:id` - that route needs the `users` permission, so a
   * cashier could never change their own password through it, and granting `users` to fix
   * that would also hand them the whole staff list. Everyone may change exactly their own
   * password: the row updated is always `req.user.id`, never an id from the body.
   *
   * The current password is required and verified against the stored scrypt envelope, so a
   * stolen open session cannot be turned into a permanent takeover without knowing it.
   * Session is left alive on purpose - the operator stays signed in on the screen they are
   * already using, and the new password governs the next login.
   */
  app.post("/api/user/change-password", async (req, res) => {
    const currentUser = req.user;
    if (!req.isAuthenticated() || !currentUser) {
      return res.status(401).json({
        message: "Not logged in",
        suggestion: "Please log in to access this resource"
      });
    }

    const parsed = changePasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        message: parsed.error.issues[0]?.message ?? "Invalid password",
        suggestion: PASSWORD_POLICY_SUMMARY
      });
    }

    const { currentPassword, newPassword } = parsed.data;

    try {
      const [user] = await db
        .select({ id: users.id, password: users.password })
        .from(users)
        .where(eq(users.id, currentUser.id))
        .limit(1);

      if (!user) {
        return res.status(404).json({
          message: "User not found",
          suggestion: "Your account may have been removed. Please log in again."
        });
      }

      // Never log either password. A wrong current password is the operator's typo, not an
      // error worth a stack trace.
      const matches = await crypto.compare(currentPassword, user.password);
      if (!matches) {
        console.warn("[auth] password change rejected for user", currentUser.id, "- current password did not match");
        return res.status(400).json({
          message: "Current password is incorrect",
          suggestion: "Please re-enter the password you used to log in."
        });
      }

      const hashedPassword = await crypto.hash(newPassword);
      await db
        .update(users)
        .set({ password: hashedPassword, updatedAt: new Date() })
        .where(eq(users.id, currentUser.id));

      console.log("[auth] password changed for user", currentUser.id);

      return res.json({ message: "Password updated successfully" });
    } catch (error) {
      console.error(
        "[auth] password change failed for user",
        currentUser.id,
        ":",
        error instanceof Error ? error.message : "unknown error",
      );
      return res.status(500).json({
        message: "Failed to update password",
        suggestion: "Please try again. If the problem persists, contact support."
      });
    }
  });


  // Setup admin user
  setupAdmin().catch(console.error);
}
