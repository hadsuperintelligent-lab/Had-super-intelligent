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
      action = "chat",
      text = "",
      voiceName = "Aoede",
      messages = [],
      mode = "HAD SUPER INTELLIGENT",
      customInstructions = "",
      image = null
    } = body;

    // =========================================================================
    // A. NEURAL HUMAN VOICE SYNTHESIS (Real Human Prosody, Zero Robotic Sound)
    // =========================================================================
    if (action === "tts") {
      const cleanSpeech = String(text || "").replace(/\*/g, "").trim().slice(0, 1200);
      if (!cleanSpeech) {
        return res.status(400).json({ error: "No text provided for speech." });
      }

      const ttsModels = ["gemini-2.5-flash-preview-tts", "gemini-2.5-flash"];
      let lastTtsError = "Neural voice unavailable.";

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
                      text: `Read the following naturally like a warm, expressive, real human being having a friendly conversation:\n\n${cleanSpeech}`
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
          const ttsData = await ttsRes.json();

          if (!ttsRes.ok) {
            lastTtsError = ttsData?.error?.message || `HTTP ${ttsRes.status}`;
            continue;
          }

          const parts = ttsData?.candidates?.[0]?.content?.parts || [];
          const audioPart = parts.find(p => p.inlineData && p.inlineData.data);
          if (audioPart) {
            return res.status(200).json({
              audioBase64: audioPart.inlineData.data,
              mimeType: audioPart.inlineData.mimeType || "audio/pcm;rate=24000",
              modelUsed: ttsModel
            });
          }
          lastTtsError = "No audio returned.";
        } catch (e) {
          clearTimeout(timer);
          lastTtsError = e?.name === "AbortError" ? "Voice timeout" : (e?.message || "TTS error");
        }
      }

      return res.status(502).json({ error: lastTtsError });
    }

    // =========================================================================
    // B. STANDARD & LIVE CONVERSATION TEXT ENGINE
    // =========================================================================
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: "No messages provided." });
    }

    const modeLower = String(mode).toLowerCase();
    const isJsonTask = modeLower.includes("cbt") || modeLower.includes("flashcard") || modeLower.includes("json");
    const isCanvasTask = modeLower.includes("canvas") || modeLower.includes("architect");
    const isFastVoiceOrFlash = (modeLower.includes("flash") || modeLower.includes("voice")) && !isJsonTask;

    const candidateModels = isFastVoiceOrFlash
      ? ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"]
      : ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.0-flash"];

    const formattingDirective = isJsonTask
      ? "Return ONLY valid JSON matching the requested schema. Do not include markdown fences or extra commentary."
      : isCanvasTask
      ? "Output complete, self-contained single-file HTML starting with <!DOCTYPE html> and ending with </html>."
      : isFastVoiceOrFlash
      ? "Speak naturally like a real human being—warm, conversational, clear, and concise (2 to 3 short sentences) with natural contractions and zero markdown, bullets, or asterisks."
      : "Format responses cleanly with clear headings, numbered steps, and concise paragraphs. Never use raw asterisk (*) characters.";

    const systemText = [
      "You are HAD SUPER INTELLIGENT, a worldwide frontier AI collaborator.",
      `Active Mode: ${mode}.`,
      "Never fabricate authors, journal names, DOIs, or fake statistics.",
      formattingDirective,
      customInstructions
    ].filter(Boolean).join("\n\n");

    // Normalize & merge consecutive same-role turns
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
        temperature: isJsonTask ? 0.35 : isCanvasTask ? 0.5 : 0.7,
        maxOutputTokens: isFastVoiceOrFlash ? 400 : 8192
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
          // Strip stray asterisks outside fenced code blocks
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
        return res.status(200).json({
          reply: result.reply,
          modelUsed: modelId,
          latencyMs: Date.now() - startedAt
        });
      }
      lastError = `${modelId}: ${result.error}`;
      if (result.error.includes("API key not valid") || result.error.includes("API_KEY_INVALID")) {
        return res.status(401).json({ error: "Invalid GEMINI_API_KEY in Vercel Settings." });
      }
    }

    // Auto-discover active models on this API key if hardcoded model names change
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
