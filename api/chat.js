   export default async function handler(req, res) {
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
      mode = "HAD Lecturer",
      customInstructions = "",
      image = null
    } = body;

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: "No messages provided." });
    }

    // 2. Smart Model Routing based on HAD Intelligence Engine
    const modeLower = String(mode).toLowerCase();
    let modelQueue = ["gemini-3.8-flash", "gemini-3.5-flash-lite"];

    if (modeLower.includes("flash")) {
      modelQueue = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];
    } else if (modeLower.includes("architect") || modeLower.includes("canvas")) {
      modelQueue = ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.5-flash-lite"];
    } else if (modeLower.includes("thinking") || modeLower.includes("research")) {
      modelQueue = ["gemini-3.8-flash", "gemini-4-hydrogen", "gemini-3.5-flash-lite"];
    }

    // 3. Build System Instruction
    const systemText = [
      "You are HAD Super Intelligent, an advanced academic and all-purpose AI platform.",
      `Active Mode: ${mode}.`,
      "Never fabricate authors, journal names, DOIs, or fake statistics.",
      customInstructions
    ]
      .filter(Boolean)
      .join("\n\n");

    // 4. Format Conversation History & Multimodal Image for Gemini API
    const contents = messages.map((msg, idx) => {
      const role = msg.role === "assistant" || msg.role === "model" ? "model" : "user";
      const parts = [{ text: String(msg.content || "") }];

      // Attach uploaded slide/diagram to the latest user message
      const isLastUserMsg = idx === messages.length - 1 && role === "user";
      if (isLastUserMsg && image && image.data) {
        parts.push({
          inlineData: {
            mimeType: image.mimeType || "image/jpeg",
            data: image.data
          }
        });
      }

      return { role, parts };
    });

    // 5. Call Gemini API with Automatic Fallback Queue
    let lastError = "All AI engines are currently busy.";

    for (const modelId of modelQueue) {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent?key=${encodeURIComponent(apiKey)}`;

      const payload = {
        systemInstruction: {
          parts: [{ text: systemText }]
        },
        contents,
        generationConfig: {
          temperature: modeLower.includes("cbt") ? 0.4 : 0.65,
          maxOutputTokens: 8192
        }
      };

      const apiRes = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });

      const data = await apiRes.json();

      if (!apiRes.ok) {
        lastError = data?.error?.message || `HTTP ${apiRes.status} on ${modelId}`;
        continue; // Try next fallback model in queue
      }

      // Extract visible answer text (excluding internal thought parts)
      const candidateParts = data?.candidates?.[0]?.content?.parts || [];
      const reply = candidateParts
        .filter(p => !p.thought && typeof p.text === "string")
        .map(p => p.text)
        .join("\n")
        .trim();

      if (reply) {
        return res.status(200).json({
          reply,
          modelUsed: modelId
        });
      }
    }

    return res.status(502).json({ error: lastError });
  } catch (err) {
    return res.status(500).json({
      error: err?.message || "Unexpected server error in /api/chat"
    });
  }
}
