import { timingSafeEqual } from "crypto";
import session from "express-session";
import connectPg from "connect-pg-simple";
import passport from "passport";
import type { Express, Request, RequestHandler } from "express";
import "./strategy";

// ── Embed token bypass ────────────────────────────────────────────────────────

declare global {
  namespace Express {
    interface Request {
      isEmbed?: boolean;
    }
  }
}

// Embedded views are read-only. These are the only writes an embedded page
// legitimately makes: loading a Power Trends country that isn't cached yet
// (forceRefresh is ignored for embeds, see routes.ts) and drawing isochrones
// on the map. Paths are relative to the /api mount.
const EMBED_WRITE_ALLOWLIST = new Set([
  "POST /power-trends/generate",
  "POST /ors/isochrones",
]);

function tokenMatches(given: unknown, secret: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Middleware that must be registered BEFORE the session auth check.
 * When a valid ?embed=<token> is present on a GET request, sets
 * req.isEmbed = true and req.user to a synthetic viewer identity so
 * that downstream middleware and route handlers treat the request as
 * authenticated without requiring a session cookie.
 */
export const embedBypass: RequestHandler = (req, _res, next) => {
  const secret = process.env.EMBED_TOKEN;
  if (!secret || !tokenMatches(req.query.embed, secret)) return next();

  const isRead = req.method === "GET" || req.method === "HEAD";
  if (!isRead && !EMBED_WRITE_ALLOWLIST.has(`${req.method} ${req.path}`)) {
    // Not an embed-permitted call: fall through to normal session auth.
    return next();
  }

  req.isEmbed = true;
  // Satisfy passport's req.user slot with a read-only viewer identity.
  // Cast needed because the real User type has additional DB fields.
  (req as any).user = { id: "embed-viewer", role: "viewer" };
  console.log(`[AUTH] Embed viewer | ${req.method} ${req.path}`);
  next();
};

declare module "express-session" {
  interface SessionData {
    userId: string;
    userEmail: string;
  }
}

export function getSession() {
  const sessionTtl = 7 * 24 * 60 * 60 * 1000;

  // Validate SESSION_SECRET — hard fail in production, warn + fallback in dev
  let sessionSecret: string;
  if (process.env.SESSION_SECRET) {
    sessionSecret = process.env.SESSION_SECRET;
  } else if (process.env.NODE_ENV === "production") {
    throw new Error("SESSION_SECRET environment variable is required in production");
  } else {
    console.warn("[AUTH] SESSION_SECRET not set — using insecure dev fallback. Set this in production!");
    sessionSecret = "dev-insecure-session-secret-change-me";
  }

  const pgStore = connectPg(session);
  const sessionStore = new pgStore({
    conString: process.env.DATABASE_URL,
    createTableIfMissing: true,
    ttl: sessionTtl,
    tableName: "sessions",
  });
  return session({
    secret: sessionSecret,
    store: sessionStore,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: sessionTtl,
    },
  });
}

export async function setupAuth(app: Express) {
  app.set("trust proxy", 1);
  app.use(getSession());
  app.use(passport.initialize());
  app.use(passport.session());
}

export const isAuthenticated: RequestHandler = (req, res, next) => {
  if (req.isEmbed) return next();
  if (req.isAuthenticated()) return next();
  return res.status(401).json({ message: "Unauthorized" });
};
