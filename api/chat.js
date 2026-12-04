export default async function handler(req, res) {
  const startedAt = Date.now();

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method Not Allowed" });

  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    return res.status(500).json({ error: "GEMINI_API_KEY is missing in Vercel Environment Variables." });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const {
      messages = [],
      mode = "HAD SUPER INTELLIGENT",
      customInstructions = "",
      image = null
    } = body;

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: "No messages provided." });
    }

    const modeLower = String(mode).toLowerCase();
    const isJsonTask = modeLower.includes("cbt") || modeLower.includes("flashcard") || modeLower.includes("json");
    const isCanvasTask = modeLower.includes("canvas") || modeLower.includes("architect");
    const isFastVoiceOrFlash = (modeLower.includes("flash") || modeLower.includes("voice")) && !isJsonTask;

    // 1. Primary + Free-Tier Compatible Model Queue (ordered fastest -> strongest)
    let candidateModels = [
      "gemini-3.5-flash-lite",
      "gemini-3.8-flash",
      "gemini-4-hydrogen",
      "gemini-4-neon",
      "gemini-2.5-flash-lite",
      "gemini-2.5-flash",
      "gemini-2.0-flash"
    ];

    if (!isFastVoiceOrFlash) {
      candidateModels = [
        "gemini-4-hydrogen",
        "gemini-4-neon",
        "gemini-3.8-flash",
        "gemini-3.5-flash-lite",
        "gemini-2.5-flash",
        "gemini-2.0-flash"
      ];
    }

    // 2. Build Clean System Prompt
    const formattingDirective = isJsonTask
      ? "Return ONLY valid JSON matching the requested schema. Do not include markdown fences or extra commentary."
      : isCanvasTask
      ? "Output complete, self-contained single-file HTML starting with <!DOCTYPE html> and ending with </html>."
      : "Format responses cleanly with clear headings, numbered steps, and concise paragraphs. Never use raw asterisk (*) characters.";

    const systemText = [
      "You are HAD SUPER INTELLIGENT, a worldwide frontier AI collaborator.",
      `Active Mode: ${mode}.`,
      "Never fabricate authors, journal names, DOIs, or fake statistics.",
      formattingDirective,
      customInstructions
    ].filter(Boolean).join("\n\n");

    // 3. Normalize Conversation Turns
    const normalized = [];
    for (const msg of messages) {
      const role = msg.role === "assistant" || msg.role === "model" ? "model" : "user";
      const text = String(msg.content || "").trim();
      if (!text) continue;
      const prev = normalized[normalized.length - 1];
      if (prev && prev.role === role) {
        prev.text += "\n\n" + text;
      } else {
        normalized.push({ role, text });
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

    // Helper to call generateContent cleanly without invalid config flags
    async function tryModel(modelId) {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const generationConfig = {
        temperature: isJsonTask ? 0.35 : isCanvasTask ? 0.5 : 0.65,
        maxOutputTokens: isFastVoiceOrFlash ? 600 : 8192
      };
      if (isJsonTask) {
        generationConfig.responseMimeType = "application/json";
      }

      const payload = {
        systemInstruction: { parts: [{ text: systemText }] },
        contents,
        generationConfig
      };

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), isFastVoiceOrFlash ? 8000 : 16000);
      try {
        const apiRes = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify(payload)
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

    // 4. Try Candidate Models First
    let lastError = "Unable to connect to AI model.";
    for (const modelId of candidateModels) {
      const result = await tryModel(modelId);
      if (result.ok) {
        return res.status(200).json({
          reply: result.reply,
          modelUsed: modelId,
          latencyMs: Date.now() - startedAt
        });
      }
      lastError = `${modelId}: ${result.error}`;
      // Stop immediately if the API key itself is invalid or quota is completely exhausted
      if (result.error.includes("API key not valid") || result.error.includes("API_KEY_INVALID")) {
        return res.status(401).json({ error: "Invalid GEMINI_API_KEY in Vercel Settings." });
      }
    }

    // 5. Auto-Discover Active Models on This API Key if Hardcoded Names Changed
    try {
      const listRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`
      );
      if (listRes.ok) {
        const listData = await listRes.json();
        const available = (listData.models || [])
          .filter(m =>
            Array.isArray(m.supportedGenerationMethods) &&
            m.supportedGenerationMethods.includes("generateContent") &&
            m.name.includes("flash")
          )
          .map(m => m.name.replace(/^models\//, ""))
          .filter(id => !candidateModels.includes(id))
          .slice(0, 3);

        for (const discoveredId of available) {
          const result = await tryModel(discoveredId);
          if (result.ok) {
            return res.status(200).json({
              reply: result.reply,
              modelUsed: discoveredId,
              latencyMs: Date.now() - startedAt
            });
          }
          lastError = `${discoveredId}: ${result.error}`;
        }
      }
    } catch {}

    return res.status(502).json({ error: lastError });
  } catch (err) {
    return res.status(500).json({ error: err?.message || "Server error" });
  }
}
