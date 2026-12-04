export default async function handler(req, res) {
  const startedAt = Date.now();

  // 1. CORS & Method Validation
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method Not Allowed. Use POST." });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      error: "Missing GEMINI_API_KEY in Vercel Environment Variables."
    });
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
    const isJsonTask =
      modeLower.includes("cbt") ||
      modeLower.includes("flashcard") ||
      modeLower.includes("json");
    const isCanvasTask =
      modeLower.includes("canvas") ||
      modeLower.includes("architect");
    const isFastVoiceOrFlash =
      (modeLower.includes("flash") || modeLower.includes("voice")) && !isJsonTask;

    // 2. Frontier Model Routing (Latest Gemini 4 & 3.5 Flash-Lite Lineup)
    let modelQueue = ["gemini-4-neon", "gemini-3.8-flash", "gemini-3.5-flash-lite"];

    if (isFastVoiceOrFlash) {
      // Ultra-low latency for Live Voice & instant chat
      modelQueue = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];
    } else if (isCanvasTask) {
      // High-output code generation for live HTML/JS apps
      modelQueue = ["gemini-4-hydrogen", "gemini-4-neon", "gemini-3.8-flash"];
    } else if (modeLower.includes("research")) {
      // Flagship deep reasoning for comprehensive research synthesis
      modelQueue = ["gemini-4-carbon", "gemini-4-neon", "gemini-3.8-flash"];
    } else if (modeLower.includes("thinking")) {
      modelQueue = ["gemini-4-neon", "gemini-4-carbon", "gemini-3.8-flash"];
    }

    // 3. Worldwide Frontier System Instruction
    const formattingDirective = isJsonTask
      ? "Return ONLY valid JSON matching the requested schema. Do not include markdown fences or extra commentary."
      : isCanvasTask
      ? "When building an interactive web app, simulator, or page, output complete, self-contained single-file HTML starting with <!DOCTYPE html> and ending with </html>."
      : "Format responses cleanly with clear headings, numbered steps, and concise paragraphs. Never use raw asterisk (*) characters for bullets or emphasis; use clean prose or standard dash (-) lists.";

    const systemText = [
      "You are HAD SUPER INTELLIGENT, a worldwide frontier AI collaborator built to assist users across every country, discipline, language, and profession.",
      "Deliver clear, accurate, globally relevant insights with depth, clarity, and practical examples.",
      `Active Mode: ${mode}.`,
      "Integrity Rule: Never fabricate authors, journal names, DOIs, or fake statistics.",
      formattingDirective,
      customInstructions
    ]
      .filter(Boolean)
      .join("\n\n");

    // 4. Normalize & Merge Consecutive Same-Role Turns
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
      const isLastUserMsg = idx === normalized.length - 1 && item.role === "user";

      if (isLastUserMsg && image && image.data) {
        parts.push({
          inlineData: {
            mimeType: image.mimeType || "image/jpeg",
            data: image.data
          }
        });
      }
      return { role: item.role, parts };
    });

    // 5. Call AI Engine with Per-Model Timeout & Automatic Fallback
    let lastError = "All HAD SUPER INTELLIGENT engines are currently busy.";

    for (const modelId of modelQueue) {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent?key=${encodeURIComponent(apiKey)}`;

      const generationConfig = {
        temperature: isJsonTask ? 0.35 : isCanvasTask ? 0.5 : 0.65,
        maxOutputTokens: isFastVoiceOrFlash ? 1024 : 8192
      };

      if (isJsonTask) {
        generationConfig.responseMimeType = "application/json";
      }

      // Disable hidden thinking delay on instant Live Voice / Flash turns
      if (isFastVoiceOrFlash) {
        generationConfig.thinkingConfig = { thinkingBudget: 0 };
      }

      const payload = {
        systemInstruction: {
          parts: [{ text: systemText }]
        },
        contents,
        generationConfig,
        safetySettings: [
          { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_ONLY_HIGH" },
          { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_ONLY_HIGH" },
          { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_ONLY_HIGH" },
          { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_ONLY_HIGH" }
        ]
      };

      const perModelTimeout = isFastVoiceOrFlash ? 9000 : 18000;
      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => controller.abort(), perModelTimeout);

      try {
        const apiRes = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify(payload)
        });

        clearTimeout(timeoutHandle);
        const data = await apiRes.json();

        if (!apiRes.ok) {
          lastError = data?.error?.message || `HTTP ${apiRes.status} on ${modelId}`;
          continue;
        }

        const candidateParts = data?.candidates?.[0]?.content?.parts || [];
        let reply = candidateParts
          .filter(p => !p.thought && typeof p.text === "string")
          .map(p => p.text)
          .join("\n")
          .trim();

        if (!reply) {
          lastError = `Empty output from ${modelId}`;
          continue;
        }

        if (isJsonTask) {
          reply = reply.replace(/^```json\s*/i, "").replace(/```$/g, "").trim();
        } else if (isCanvasTask && reply.includes("<!DOCTYPE html")) {
          reply = reply.replace(/^```html\s*/i, "").replace(/```$/g, "").trim();
        } else {
          // Remove any stray asterisks outside fenced code blocks
          reply = reply
            .split(/(```[\s\S]*?```)/g)
            .map((chunk, i) => (i % 2 === 1 ? chunk : chunk.replace(/\*/g, "")))
            .join("");
        }

        return res.status(200).json({
          reply,
          modelUsed: modelId,
          latencyMs: Date.now() - startedAt
        });
      } catch (fetchErr) {
        clearTimeout(timeoutHandle);
        lastError = fetchErr?.name === "AbortError"
          ? `Timeout on ${modelId}`
          : (fetchErr?.message || `Network error on ${modelId}`);
      }
    }

    return res.status(502).json({ error: lastError });
  } catch (err) {
    return res.status(500).json({
      error: err?.message || "Unexpected server error in /api/chat"
    });
  }
}
