export default async function handler(req, res) {
  const startedAt = Date.now();

  const ALLOWED_ORIGINS = ["https://hadsuperintelligent.vercel.app"];
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method Not Allowed" });

  // ---- Account check + rate limit ----
  const WINDOW_MS = 60000;
  const LIMITS = { anon: 12, user: 40 };
  const hits = (globalThis.__hadHits = globalThis.__hadHits || new Map());
  const tokenCache = (globalThis.__hadTokens = globalThis.__hadTokens || new Map());

  async function identify() {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
    const webKey = (process.env.FIREBASE_WEB_API_KEY || "").trim();
    if (!m || !webKey) return null;
    const cached = tokenCache.get(m[1]);
    if (cached && cached.exp > Date.now()) return cached.who;
    try {
      const r = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(webKey)}`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: m[1] }) }
      );
      if (!r.ok) return null;
      const u = ((await r.json()).users || [])[0];
      if (!u) return null;
      const who = { uid: u.localId, verified: !!u.emailVerified };
      if (tokenCache.size > 500) tokenCache.clear();
      tokenCache.set(m[1], { who, exp: Date.now() + 300000 });
      return who;
    } catch { return null; }
  }

  const who = await identify();
  if (!who && process.env.REQUIRE_AUTH === "true") {
    return res.status(401).json({ error: "Please sign in to use HAD SUPER INTELLIGENT." });
  }
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
  const trusted = !!(who && who.verified);
  const bucket = trusted ? "u:" + who.uid : "ip:" + ip;
  const now = Date.now();
  const recent = (hits.get(bucket) || []).filter(t => now - t < WINDOW_MS);
  if (recent.length >= (trusted ? LIMITS.user : LIMITS.anon)) {
    hits.set(bucket, recent);
    res.setHeader("Retry-After", "60");
    return res.status(429).json({ error: "Too many requests. Please wait a minute and try again." });
  }
  recent.push(now);
  hits.set(bucket, recent);
  if (hits.size > 5000) hits.clear();

  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    return res.status(500).json({ error: "GEMINI_API_KEY is missing in Vercel Environment Variables." });
  }

  // Helper: Synthesize real human neural speech via Gemini TTS
  async function synthesizeHumanSpeech(speechText, voiceName = "Aoede") {
    const cleanSpeech = String(speechText || "").replace(/\*/g, "").trim().slice(0, 1000);
    if (!cleanSpeech) return null;

    const ttsModels = ["gemini-2.5-flash-preview-tts", "gemini-2.5-flash"];
    for (const ttsModel of ttsModels) {
      const ttsUrl = `https://generativelanguage.googleapis.com/v1beta/models/${ttsModel}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 11000);

      try {
        const ttsRes = await fetch(ttsUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            contents: [
              {
                role: "user",
                parts: [
                  {
                    text: `Speak the following aloud naturally like a warm, expressive, real human being in a live conversation:\n\n${cleanSpeech}`
                  }
                ]
              }
            ],
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: {
                    voiceName: voiceName || "Aoede"
                  }
                }
              }
            }
          })
        });
        clearTimeout(timer);
        if (!ttsRes.ok) continue;

        const ttsData = await ttsRes.json();
        const parts = ttsData?.candidates?.[0]?.content?.parts || [];
        const audioPart = parts.find(p => p.inlineData && p.inlineData.data);
        if (audioPart) {
          return {
            audioBase64: audioPart.inlineData.data,
            mimeType: audioPart.inlineData.mimeType || "audio/pcm;rate=24000"
          };
        }
      } catch {
        clearTimeout(timer);
      }
    }
    return null;
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const {
      action = "chat",
      text = "",
      voiceName = "Aoede",
      messages = [],
      mode = "HAD SUPER INTELLIGENT",
      customInstructions = "",
      image = null
    } = body;

    // A. Standalone TTS (for "Listen" button & Voice Preview)
    if (action === "tts") {
      const audio = await synthesizeHumanSpeech(text, voiceName);
      if (!audio) return res.status(502).json({ error: "Human neural voice unavailable." });
      return res.status(200).json(audio);
    }

    // B. Conversation / Live Turn Engine
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: "No messages provided." });
    }

    const modeLower = String(mode).toLowerCase();
    const isLiveTurn = action === "live_turn" || modeLower.includes("voice");
    const isJsonTask = modeLower.includes("cbt") || modeLower.includes("flashcard") || modeLower.includes("json");
    const isCanvasTask = modeLower.includes("canvas") || modeLower.includes("architect");
    const isFastVoiceOrFlash = (modeLower.includes("flash") || isLiveTurn) && !isJsonTask;

    const candidateModels = isFastVoiceOrFlash
      ? ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"]
      : ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.0-flash"];

    const formattingDirective = isJsonTask
      ? "Return ONLY valid JSON matching the requested schema. Do not include markdown fences or extra commentary."
      : isCanvasTask
      ? "Output complete, self-contained single-file HTML starting with <!DOCTYPE html> and ending with </html>."
      : isLiveTurn
      ? "You are in a live spoken voice conversation. Respond naturally like a real human being—warm, conversational, engaging, and concise (2 to 3 short sentences) with natural contractions and zero markdown, bullets, or asterisks."
      : "Format responses cleanly with clear headings, numbered steps, and concise paragraphs. Never use raw asterisk (*) characters.";

    const systemText = [
      "You are HAD SUPER INTELLIGENT, a worldwide frontier AI collaborator.",
      `Active Mode: ${mode}.`,
      "Never fabricate authors, journal names, DOIs, or fake statistics.",
      formattingDirective,
      customInstructions
    ].filter(Boolean).join("\n\n");

    const normalized = [];
    for (const msg of messages) {
      const role = msg.role === "assistant" || msg.role === "model" ? "model" : "user";
      const msgText = String(msg.content || "").trim();
      if (!msgText) continue;
      const prev = normalized[normalized.length - 1];
      if (prev && prev.role === role) {
        prev.text += "\n\n" + msgText;
      } else {
        normalized.push({ role, text: msgText });
      }
    }
    while (normalized.length > 0 && normalized[0].role !== "user") {
      normalized.shift();
    }
    if (normalized.length === 0) {
      return res.status(400).json({ error: "No valid user prompt provided." });
    }

    const contents = normalized.map((item, idx) => {
      const parts = [{ text: item.text }];
      if (idx === normalized.length - 1 && item.role === "user" && image && image.data) {
        parts.push({
          inlineData: {
            mimeType: image.mimeType || "image/jpeg",
            data: image.data
          }
        });
      }
      return { role: item.role, parts };
    });

    async function tryModel(modelId) {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const generationConfig = {
        temperature: isJsonTask ? 0.35 : isCanvasTask ? 0.5 : 0.72,
        maxOutputTokens: isFastVoiceOrFlash ? 350 : 8192
      };
      if (isJsonTask) generationConfig.responseMimeType = "application/json";

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), isFastVoiceOrFlash ? 8000 : 16000);
      try {
        const apiRes = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemText }] },
            contents,
            generationConfig
          })
        });
        clearTimeout(timer);
        const data = await apiRes.json();
        if (!apiRes.ok) {
          return { ok: false, error: data?.error?.message || `HTTP ${apiRes.status}` };
        }
        const parts = data?.candidates?.[0]?.content?.parts || [];
        let reply = parts
          .filter(p => !p.thought && typeof p.text === "string")
          .map(p => p.text)
          .join("\n")
          .trim();

        if (!reply) return { ok: false, error: "Empty response" };

        if (isJsonTask) {
          reply = reply.replace(/^```json\s*/i, "").replace(/```$/g, "").trim();
        } else if (isCanvasTask && reply.includes("<!DOCTYPE html")) {
          reply = reply.replace(/^```html\s*/i, "").replace(/```$/g, "").trim();
        } else {
          reply = reply
            .split(/(```[\s\S]*?```)/g)
            .map((chunk, i) => (i % 2 === 1 ? chunk : chunk.replace(/\*/g, "")))
            .join("");
        }
        return { ok: true, reply };
      } catch (e) {
        clearTimeout(timer);
        return { ok: false, error: e?.name === "AbortError" ? "Timeout" : (e?.message || "Network error") };
      }
    }

    let lastError = "Unable to connect to AI model.";
    for (const modelId of candidateModels) {
      const result = await tryModel(modelId);
      if (result.ok) {
        let audio = null;
        if (isLiveTurn) {
          audio = await synthesizeHumanSpeech(result.reply, voiceName);
        }

        return res.status(200).json({
          reply: result.reply,
          audioBase64: audio?.audioBase64 || null,
          mimeType: audio?.mimeType || null,
          modelUsed: modelId,
          latencyMs: Date.now() - startedAt
        });
      }
      lastError = `${modelId}: ${result.error}`;
    }

    return res.status(502).json({ error: lastError });
  } catch (err) {
    return res.status(500).json({ error: err?.message || "Server error" });
  }
}
