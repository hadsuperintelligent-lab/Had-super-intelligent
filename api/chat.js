// api/chat.js — HAD SUPER INTELLIGENT Serverless AI & Neural Voice Handler (Upgraded Dec 2026)

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "";
const FIREBASE_WEB_API_KEY = process.env.FIREBASE_WEB_API_KEY || "AIzaSyCSdXaDFd-ckfLe2zMd8EFVVRfbBiA-AJM";

const TEXT_MODEL_FAST = "gemini-4-hydrogen";
const TEXT_MODEL_PRO = "gemini-4-neon";
const TEXT_MODEL_FALLBACK = "gemini-3.8-flash";
const TTS_MODEL = "gemini-3.8-flash-tts";

// In-memory rate limiter per IP/User (resets on cold start)
const rateBuckets = new Map();
function checkRateLimit(key, maxPerMin = 40) {
  const now = Date.now();
  const entry = rateBuckets.get(key) || { count: 0, resetAt: now + 60_000 };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + 60_000;
  }
  entry.count += 1;
  rateBuckets.set(key, entry);
  return entry.count <= maxPerMin;
}

function sanitizeOutputText(raw) {
  if (!raw) return "";
  // Preserve fenced code blocks while stripping stray asterisks outside code blocks
  const codeBlocks = [];
  let text = String(raw).replace(/```[\s\S]*?```/g, match => {
    const idx = codeBlocks.length;
    codeBlocks.push(match);
    return `@@CODE_BLOCK_${idx}@@`;
  });

  text = text
    .replace(/\*{1,3}([^*\n]+?)\*{1,3}/g, "$1")
    .replace(/^\s*\*\s+/gm, "• ")
    .replace(/\*/g, "");

  codeBlocks.forEach((block, idx) => {
    text = text.replace(`@@CODE_BLOCK_${idx}@@`, block);
  });

  return text.trim();
}

function sanitizeForSpeech(raw) {
  return String(raw || "")
    .replace(/```[\s\S]*?```/g, " Code block provided on screen. ")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/\[Page\s*([^\]]+)\]/gi, "Page $1")
    .replace(/[*_`#>~|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 950);
}

async function verifyFirebaseIdToken(authHeader) {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const idToken = authHeader.slice(7).trim();
  if (!idToken) return null;

  try {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(FIREBASE_WEB_API_KEY)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken })
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const user = data?.users?.[0];
    if (!user) return null;
    return {
      uid: user.localId,
      email: user.email || "",
      emailVerified: Boolean(user.emailVerified)
    };
  } catch {
    return null;
  }
}

function buildGeminiContents(messages = [], image = null) {
  const safeMessages = Array.isArray(messages) ? messages.slice(-14) : [];
  const contents = [];

  for (let i = 0; i < safeMessages.length; i++) {
    const msg = safeMessages[i];
    if (!msg || !msg.content) continue;
    const role = msg.role === "assistant" || msg.role === "model" ? "model" : "user";
    const parts = [{ text: String(msg.content) }];

    // Attach uploaded image to the final user turn
    if (i === safeMessages.length - 1 && role === "user" && image?.data) {
      parts.push({
        inlineData: {
          mimeType: image.mimeType || "image/jpeg",
          data: image.data
        }
      });
    }

    // Merge consecutive turns with identical roles to satisfy Gemini API turn rules
    if (contents.length > 0 && contents[contents.length - 1].role === role) {
      contents[contents.length - 1].parts.push(...parts);
    } else {
      contents.push({ role, parts });
    }
  }

  // Gemini 4 rejects requests ending with a model turn
  while (contents.length > 0 && contents[contents.length - 1].role === "model") {
    contents.pop();
  }

  if (contents.length === 0) {
    contents.push({ role: "user", parts: [{ text: "Hello HAD SUPER INTELLIGENT." }] });
  }

  return contents;
}

async function callGeminiModel(model, payload) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, data };
}

async function generateTextReply({ messages, mode, customInstructions, image, isVoiceTurn = false }) {
  const modeStr = String(mode || "").toUpperCase();
  const useProModel =
    !isVoiceTurn &&
    (modeStr.includes("THINKING") ||
      modeStr.includes("RESEARCH") ||
      modeStr.includes("ARCHITECT") ||
      modeStr.includes("CANVAS"));

  const primaryModel = useProModel ? TEXT_MODEL_PRO : TEXT_MODEL_FAST;

  const baseSystemPrompt = [
    "You are HAD SUPER INTELLIGENT, a worldwide frontier AI platform uniting deep reasoning, research, software architecture, education, and executive productivity.",
    "CORE ACCURACY & INTEGRITY RULES:",
    "1. Never invent, fabricate, or guess academic citations, author names, journal titles, DOIs, URLs, or statistical figures.",
    "2. When grounded in an uploaded document, answer strictly from the provided text and cite exact [Page X] markers.",
    "3. Formatting rule: Do NOT use raw asterisk (*) characters anywhere in your response. Use clean plain paragraphs, numbered steps (1., 2., 3.), dash bullets (- ), or ### section headers.",
    isVoiceTurn
      ? "4. LIVE VOICE MODE: Respond naturally, warmly, and conversationally in 2 to 4 concise spoken sentences without markdown lists, code blocks, or symbols."
      : "4. Deliver thorough, well-structured, high-signal responses tailored to the user's selected mode and domain."
  ].join("\n");

  const fullSystemInstruction = customInstructions
    ? `${baseSystemPrompt}\n\nSESSION CONTEXT & DIRECTIVES:\n${customInstructions}`
    : baseSystemPrompt;

  const payload = {
    systemInstruction: {
      parts: [{ text: fullSystemInstruction }]
    },
    contents: buildGeminiContents(messages, image),
    generationConfig: {
      maxOutputTokens: isVoiceTurn ? 350 : 8192
    }
  };

  // Ordered model chain: Primary -> Hydrogen -> 3.8 Flash (ensures seamless Free & Paid tier support)
  const modelChain = [...new Set([primaryModel, TEXT_MODEL_FAST, TEXT_MODEL_FALLBACK])];
  let lastError = "AI engine error";

  for (const model of modelChain) {
    const res = await callGeminiModel(model, payload);
    if (res.ok) {
      const rawReply = res.data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || "";
      if (rawReply) {
        return sanitizeOutputText(rawReply);
      }
    }
    lastError = res.data?.error?.message || `AI engine error (${res.status})`;
  }

  throw new Error(lastError);
}

async function synthesizeNeuralAudio(text, voiceName = "Aoede") {
  const spokenText = sanitizeForSpeech(text);
  if (!spokenText) return null;

  const allowedVoices = new Set(["Aoede", "Leda", "Zephyr", "Orus", "Kore", "Charon", "Puck", "Fenrir"]);
  const selectedVoice = allowedVoices.has(voiceName) ? voiceName : "Aoede";

  // Gemini 3.8 Flash TTS treats input text strictly as a verbatim transcript
  const payload = {
    contents: [
      {
        role: "user",
        parts: [{ text: spokenText }]
      }
    ],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: selectedVoice
          }
        }
      }
    }
  };

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${TTS_MODEL}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });

    if (!response.ok) return null;
    const data = await response.json().catch(() => ({}));
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const audioPart = parts.find(p => p.inlineData?.data);
    if (!audioPart) return null;

    return {
      audioBase64: audioPart.inlineData.data,
      mimeType: audioPart.inlineData.mimeType || "audio/pcm;rate=24000"
    };
  } catch {
    return null;
  }
}

export default async function handler(req, res) {
  // CORS Headers
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed. Use POST." });
  }

  if (!GEMINI_API_KEY) {
    return res.status(500).json({
      error: "Server configuration incomplete: GEMINI_API_KEY is not set in environment variables."
    });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const verifiedUser = await verifyFirebaseIdToken(req.headers.authorization);

    const clientIp =
      (req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
      req.socket?.remoteAddress ||
      "anonymous";
    const rateKey = verifiedUser ? `uid:${verifiedUser.uid}` : `ip:${clientIp}`;

    if (!checkRateLimit(rateKey, verifiedUser ? 60 : 30)) {
      return res.status(429).json({
        error: "Too many requests. Please pause a few seconds and try again."
      });
    }

    const { action = "chat", text, voiceName, messages, mode, customInstructions, image } = body;

    // 1. Standalone Neural Text-to-Speech Request
    if (action === "tts") {
      if (!text || !String(text).trim()) {
        return res.status(400).json({ error: "Text is required for TTS synthesis." });
      }
      const audio = await synthesizeNeuralAudio(text, voiceName);
      if (!audio) {
        return res.status(200).json({ audioBase64: null, fallback: true });
      }
      return res.status(200).json(audio);
    }

    // 2. Hands-Free Live Voice Conversational Turn (Text + Neural Audio in One Round-Trip)
    if (action === "live_turn") {
      const reply = await generateTextReply({
        messages,
        mode: mode || "HAD LIVE VOICE",
        customInstructions,
        image: null,
        isVoiceTurn: true
      });
      const audio = await synthesizeNeuralAudio(reply, voiceName);
      return res.status(200).json({
        reply,
        audioBase64: audio?.audioBase64 || null,
        mimeType: audio?.mimeType || null
      });
    }

    // 3. Standard & Multimodal Chat / Reasoning / Canvas / CBT / Document Analysis
    const reply = await generateTextReply({
      messages,
      mode,
      customInstructions,
      image,
      isVoiceTurn: false
    });

    return res.status(200).json({ reply });
  } catch (err) {
    return res.status(500).json({
      error: err?.message || "HAD SUPER INTELLIGENT encountered an unexpected server error."
    });
  }
}
