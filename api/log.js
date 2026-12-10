// api/log.js — receives crash and error reports from the app and writes them to Vercel Logs.
// View them in Vercel > your project > Logs, and search for: client_error
// Privacy: never stores chat text. Emails, tokens and long secret-looking strings are removed.

const buckets = new Map();
function limited(ip, max = 20) {
  const now = Date.now();
  const b = buckets.get(ip) || { n: 0, reset: now + 60_000 };
  if (now > b.reset) { b.n = 0; b.reset = now + 60_000; }
  b.n += 1;
  buckets.set(ip, b);
  return b.n > max;
}

const clip = (v, n) => String(v == null ? "" : v).slice(0, n);

function redact(s) {
  return String(s)
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[email]")
    .replace(/Bearer\s+[\w.\-]+/gi, "Bearer [token]")
    .replace(/([?&](?:key|token|access_token|id_token)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/[A-Za-z0-9_\-]{40,}/g, "[long-string]");
}

export default function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).end();

  const ip = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "anon";
  if (limited(ip)) return res.status(429).end();

  let b = req.body;
  if (typeof b === "string") { try { b = JSON.parse(b); } catch { b = {}; } }
  b = b || {};

  console.log(JSON.stringify({
    kind: "client_error",
    t: new Date().toISOString(),
    type: clip(b.type, 30),
    message: redact(clip(b.message, 300)),
    stack: redact(clip(b.stack, 1200)),
    page: clip(b.page, 30),
    version: clip(b.version, 20),
    online: Boolean(b.online),
    signedIn: Boolean(b.signedIn),
    code: clip(b.code, 30),
    status: Number(b.status) || undefined,
    action: clip(b.action, 20),
    requestId: clip(b.requestId, 20),
    ua: clip(req.headers["user-agent"], 160)
  }));

  return res.status(204).end();
}

