const express = require("express");
const router = express.Router();

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || "").trim());
}

// Visitor write: uses the restricted visitor connection (INSERT only).
router.post("/subscribe", async (req, res) => {
  const pool = req.app.get("pgVisitorPool") || req.app.get("pgPool");
  if (!pool) return res.status(500).json({ error: "pgPool_missing" });

  const email = String(req.body?.email || "").trim();
  const emailNorm = email.toLowerCase();
  const consent = Boolean(req.body?.consent);

  if (!isValidEmail(email)) return res.status(400).json({ error: "invalid_email" });
  if (!consent) return res.status(400).json({ error: "consent_required" });

  // Plain INSERT: "ON CONFLICT" would need read access to the email column.
  // An address that is already subscribed (unique violation) counts as success,
  // so the answer never reveals whether an address is on the list.
  try {
    await pool.query(
      `INSERT INTO public.newsletter_subscriptions (email, email_norm, created_at)
       VALUES ($1, $2, now())`,
      [email, emailNorm]
    );
  } catch (e) {
    if (e?.code !== "23505") {
      console.error("POST /api/public/newsletter/subscribe error", e);
      return res.status(500).json({ error: "internal_error" });
    }
  }

  return res.json({ ok: true });
});

module.exports = router;