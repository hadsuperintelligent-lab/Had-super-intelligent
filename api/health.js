// api/health.js — a safe "is the server alive?" address for uptime monitors.
// It checks that the AI key exists but does NOT call Gemini, so it costs nothing.

export default function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") return res.status(200).end();

  const geminiKey = Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY);
  const ok = geminiKey;

  return res.status(ok ? 200 : 503).json({
    ok,
    time: new Date().toISOString(),
    version: (process.env.VERCEL_GIT_COMMIT_SHA || "dev").slice(0, 7),
    region: process.env.VERCEL_REGION || "unknown",
    checks: { geminiKey }
  });
}
