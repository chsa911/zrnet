// backend/server.js
const path = require("path");
require("dotenv").config({
  path: path.resolve(__dirname, "../.env"),
  debug: true,
  override: true,
});

const { Pool } = require("pg");
const app = require("./app");

// ✅ Read from env, provide defaults
const PORT = Number(process.env.PORT || 4000);
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error("❌ Missing DATABASE_URL in environment (.env)");
  process.exit(1);
}

const u = new URL(DATABASE_URL);
console.log("[env] DB user:", u.username, "| host:", u.host, "| db:", u.pathname.slice(1));

// Neon / hosted Postgres typically requires SSL.
// If your DATABASE_URL contains sslmode=require, enable SSL for node-postgres.
const needsSSL =
  /sslmode=require/i.test(DATABASE_URL) ||
  String(process.env.PGSSLMODE || "").toLowerCase() === "require" ||
  /neon\.tech/i.test(DATABASE_URL);

const pool = new Pool({
  connectionString: DATABASE_URL,
  ...(needsSSL ? { ssl: { rejectUnauthorized: false } } : {}),
});

// Visitor writes (guest comments, newsletter sign-up) use their own database
// role that may only INSERT into those two tables (backend/sql/visitor_writer_role.sql).
// Only the admin connection above can read or change data. Without
// VISITOR_DATABASE_URL the visitor writes fall back to the main connection.
const VISITOR_DATABASE_URL = String(process.env.VISITOR_DATABASE_URL || "").trim();
const visitorPool = VISITOR_DATABASE_URL
  ? new Pool({
      connectionString: VISITOR_DATABASE_URL,
      max: 3,
      ...(needsSSL || /neon\.tech/i.test(VISITOR_DATABASE_URL) ? { ssl: { rejectUnauthorized: false } } : {}),
    })
  : null;
if (visitorPool) {
  console.log("[env] visitor writes use DB user:", new URL(VISITOR_DATABASE_URL).username);
} else {
  console.warn("⚠️ VISITOR_DATABASE_URL not set: visitor writes use the main DB connection");
}

console.log("[env] DATABASE_URL set =", Boolean(process.env.DATABASE_URL));

let startReleaseJob = null;
try {
  // keep this optional; job might not exist or might still be Mongo-based
  ({ start: startReleaseJob } = require("./jobs/releaseMarks"));
} catch (e) {
  // only a missing file is OK; a broken job file must be visible
  if (e?.code !== "MODULE_NOT_FOUND") console.error("[server] failed to load jobs/releaseMarks", e);
}

let server = null;
let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;

  console.log(`
👋 Shutting down (${signal})...`);
  try {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  } catch {}

  try {
    await pool.end();
  } catch {}
  try {
    if (visitorPool) await visitorPool.end();
  } catch {}

  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

(async () => {
  try {
    // ✅ Test Postgres connection
    await pool.query("select 1 as ok");
    console.log("✅ Postgres connected");

    // Optional: show DB name/user
    const info = await pool.query(
      "select current_database() as db, current_user as usr"
    );
    console.log("DB name:", info.rows[0]?.db, "| user:", info.rows[0]?.usr);

    // Make pool accessible if other modules want it via app.get("pgPool")
    app.set("pgPool", pool);
    app.set("pgVisitorPool", visitorPool || pool);

    // If the job supports PG, pass pool; otherwise it may throw (caught below if you wrap inside)
    if (typeof startReleaseJob === "function") {
      try {
        startReleaseJob({ pool });
      } catch (e) {
        console.warn("⚠️ releaseMarks job failed to start (ignored):", e?.message || e);
      }
    }

    server = app.listen(PORT, "0.0.0.0", () => {
      console.log(`🚀 API listening on http://0.0.0.0:${PORT}`);
      // Visitors are served only from the pre-built snapshot (no DB access);
      // it replaces the old warmPublicCache job (rebuilt nightly + admin button).
      try {
        require("./utils/publicSnapshot").start({ pool, port: PORT });
      } catch (e) {
        console.error("[server] publicSnapshot failed to start", e);
      }
      // Neue Autoren automatisch mit Wikidata abgleichen (nur sichere Treffer)
      try {
        if (process.env.ENRICH_AUTHORS !== "off") require("./jobs/enrichNewAuthors").start({ pool });
      } catch (e) {
        console.error("[server] enrichNewAuthors failed to start", e);
      }
    });
  } catch (err) {
    console.error("❌ Postgres connection error:", err);
    try {
      await pool.end();
    } catch {}
    process.exit(1);
  }
})();
