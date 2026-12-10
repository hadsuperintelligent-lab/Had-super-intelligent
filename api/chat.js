// api/chat.js — HAD SUPER INTELLIGENT Multi-Quota & Low-Latency Handler (with monitoring)
// Changes in this version: request IDs, structured logs (no chat text, no emails, no keys),
// clear error codes, a total time budget per request, and friendly error messages.

import { randomUUID } from "node:crypto";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "";
const FIREBASE_WEB_API_KEY = process.env.FIREBASE_WEB_API_KEY || "AIzaSyCSdXaDFd-ckfLe2zMd8EFVVRfbBiA-AJM";

const TEXT_MODEL_PRO = "gemini-4-neon";
const TEXT_MODEL_FAST = "gemini-4-hydrogen";
const FREE_MODEL_PRIMARY = "gemini-3.5-flash-lite";
const FREE_MODEL_SECONDARY = "gemini-3.8-flash-lite";
const FREE_MODEL_TERTIARY = "gemini-3.8-flash";
const FREE_MODEL_QUATERNARY = "gemini-3.5-flash";
const TTS_MODEL_REALTIME = "gemini-3.8-flash-lite-tts";

// Total time allowed for all model attempts in one request (milliseconds).
// If your Vercel plan stops functions after 10 seconds, raise the limit in vercel.json (see notes).
const BUDGET_TEXT_MS = Number(process.env.AI_BUDGET_MS) || 40000;
const BUDGET_VOICE_MS = 9000;

/* ---------- logging ---------- */
function logEvent(kind, data = {}) {
  try {
    console.log(JSON.stringify({ kind, t: new Date().toISOString(), ...data }));
  } catch {}
}

class AiError extends Error {
  constructor(message, code, status, attempts = []) {
    super(message);
    this.code = code;
    this.status = status;
    this.attempts = attempts;
  }
}

function classifyFailure(attempts) {
  const st = attempts.map(a => a.status);
  if (st.length && st.every(s => s === 400)) {
    return { code: "BAD_REQUEST", status: 400, msg: "The AI could not read that request. The file may be too large or in an unsupported format." };
  }
  if (st.some(s => s === 429)) {
    return { code: "AI_BUSY", status: 429, msg: "The AI is very busy right now. Please wait a few seconds and try again." };
  }
  if (st.some(s => s === 408)) {
    return { code: "AI_TIMEOUT", status: 503, msg: "The AI took too long to answer. Please try again." };
  }
  return { code: "AI_UNAVAILABLE", status: 503, msg: "The AI is temporarily unavailable. Please try again in a moment." };
}

/* ---------- rate limit ---------- */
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
    .slice(0, 480);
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
  const safeMessages = Array.isArray(messages) ? messages.slice(-12) : [];
  const contents = [];

  for (let i = 0; i < safeMessages.length; i++) {
    const msg = safeMessages[i];
    if (!msg || !msg.content) continue;
    const role = msg.role === "assistant" || msg.role === "model" ? "model" : "user";
    const parts = [{ text: String(msg.content) }];

    if (i === safeMessages.length - 1 && role === "user" && image?.data) {
      parts.push({
        inlineData: {
          mimeType: image.mimeType || "image/jpeg",
          data: image.data
        }
      });
    }

    if (contents.length > 0 && contents[contents.length - 1].role === role) {
      contents[contents.length - 1].parts.push(...parts);
    } else {
      contents.push({ role, parts });
    }
  }

  while (contents.length > 0 && contents[contents.length - 1].role === "model") {
    contents.pop();
  }

  if (contents.length === 0) {
    contents.push({ role: "user", parts: [{ text: "Hello HAD SUPER INTELLIGENT." }] });
  }

  return contents;
}

async function callGeminiModel(model, payload, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify(payload)
    });
    const data = await response.json().catch(() => ({}));
    return { ok: response.ok, status: response.status, data };
  } catch (err) {
    return { ok: false, status: 408, data: { error: { message: err?.message || "Request timeout" } } };
  } finally {
    clearTimeout(timer);
  }
}

async function generateTextReply({ messages, mode, customInstructions, image, isVoiceTurn = false }) {
  const modeStr = String(mode || "").toUpperCase();
  const useProModel =
    !isVoiceTurn &&
    (modeStr.includes("THINKING") ||
      modeStr.includes("RESEARCH") ||
      modeStr.includes("ARCHITECT") ||
      modeStr.includes("CANVAS"));

  const baseSystemPrompt = [
    "You are HAD SUPER INTELLIGENT, a worldwide frontier AI platform.",
    "CORE RULES:",
    "1. Never invent academic citations, author names, DOIs, URLs, or statistical figures.",
    "2. When grounded in an uploaded document, answer strictly from the text and cite exact [Page X] markers.",
    "3. Never use raw asterisk (*) characters anywhere in your response.",
    isVoiceTurn
      ? "4. LIVE VOICE MODE: Answer immediately in 1 to 3 short, warm, spoken sentences with zero markdown, bullets, or symbols."
      : "4. Deliver thorough, well-structured, high-signal responses tailored to the user's selected mode."
  ].join("\n");

  const fullSystemInstruction = customInstructions
    ? `${baseSystemPrompt}\n\nSESSION DIRECTIVES:\n${customInstructions}`
    : baseSystemPrompt;

  const payload = {
    systemInstruction: {
      parts: [{ text: fullSystemInstruction }]
    },
    contents: buildGeminiContents(messages, image),
    generationConfig: {
      maxOutputTokens: isVoiceTurn ? 180 : 8192,
      temperature: isVoiceTurn ? 0.6 : 0.7
    }
  };

  // Multi-pool model chain: prioritizes fast high-quota free models while supporting Gemini 4 on paid keys
  const modelChain = isVoiceTurn
    ? [FREE_MODEL_PRIMARY, FREE_MODEL_SECONDARY, FREE_MODEL_QUATERNARY, FREE_MODEL_TERTIARY]
    : useProModel
      ? [TEXT_MODEL_PRO, FREE_MODEL_PRIMARY, FREE_MODEL_SECONDARY, FREE_MODEL_QUATERNARY, FREE_MODEL_TERTIARY]
      : [TEXT_MODEL_FAST, FREE_MODEL_PRIMARY, FREE_MODEL_SECONDARY, FREE_MODEL_QUATERNARY, FREE_MODEL_TERTIARY];

  const deadline = Date.now() + (isVoiceTurn ? BUDGET_VOICE_MS : BUDGET_TEXT_MS);
  const perModelMs = isVoiceTurn ? 4200 : 16000;
  const attempts = [];
  let lastMessage = "";

  for (const model of modelChain) {
    const remaining = deadline - Date.now() - 200;
    if (remaining < 1500) {
      attempts.push({ model, status: 408, note: "time budget used up" });
      break;
    }
    const started = Date.now();
    const res = await callGeminiModel(model, payload, Math.min(perModelMs, remaining));
    const ms = Date.now() - started;

    if (res.ok) {
      if (res.data?.promptFeedback?.blockReason) {
        throw new AiError("The AI could not answer that request.", "BLOCKED", 400, [...attempts, { model, status: 200, ms, note: "blocked" }]);
      }
      const rawReply = res.data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || "";
      if (rawReply) {
        attempts.push({ model, status: 200, ms });
        return { reply: sanitizeOutputText(rawReply), model, attempts };
      }
      attempts.push({ model, status: 204, ms, note: "empty reply" });
      continue;
    }
    attempts.push({ model, status: res.status, ms });
    lastMessage = res.data?.error?.message || "";
  }

  const info = classifyFailure(attempts);
  logEvent("ai_failed", { code: info.code, attempts, detail: String(lastMessage).slice(0, 200) });
  throw new AiError(info.msg, info.code, info.status, attempts);
}

async function synthesizeNeuralAudio(text, voiceName = "Aoede", timeoutMs = 4200) {
  const spokenText = sanitizeForSpeech(text);
  if (!spokenText) return null;

  const allowedVoices = new Set(["Aoede", "Leda", "Zephyr", "Orus", "Kore", "Charon", "Puck", "Fenrir"]);
  const selectedVoice = allowedVoices.has(voiceName) ? voiceName : "Aoede";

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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${TTS_MODEL_REALTIME}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      logEvent("tts_failed", { status: response.status });
      return null;
    }
    const data = await response.json().catch(() => ({}));
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const audioPart = parts.find(p => p.inlineData?.data);
    if (!audioPart) {
      logEvent("tts_failed", { status: 200, note: "no audio in reply" });
      return null;
    }

    return {
      audioBase64: audioPart.inlineData.data,
      mimeType: audioPart.inlineData.mimeType || "audio/pcm;rate=24000"
    };
  } catch (err) {
    logEvent("tts_failed", { status: 0, note: err?.name === "AbortError" ? "timeout" : "network" });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export default async function handler(req, res) {
  const requestId = randomUUID().slice(0, 8);
  const started = Date.now();
  res.setHeader("x-request-id", requestId);
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Expose-Headers", "x-request-id");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed. Use POST.", code: "METHOD", requestId });

  let action = "?";
  let auth = "guest";
  const done = (status, extra = {}) =>
    logEvent("request", { id: requestId, action, status, ms: Date.now() - started, auth, ...extra });

  if (!GEMINI_API_KEY) {
    logEvent("server_config", { id: requestId, problem: "GEMINI_API_KEY is not set" });
    return res.status(500).json({
      error: "The server is not set up correctly yet. Please tell the app owner.",
      code: "SERVER_CONFIG",
      requestId
    });
  }

  try {
    let body;
    try {
      body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    } catch {
      done(400, { code: "BAD_JSON" });
      return res.status(400).json({ error: "The request was not understood. Please try again.", code: "BAD_JSON", requestId });
    }

    const verifiedUser = await verifyFirebaseIdToken(req.headers.authorization);
    if (verifiedUser) auth = "user";

    const clientIp =
      (req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
      req.socket?.remoteAddress ||
      "anonymous";
    const rateKey = verifiedUser ? `uid:${verifiedUser.uid}` : `ip:${clientIp}`;

    const { action: bodyAction = "chat", text, voiceName, messages, mode, customInstructions, image } = body;
    action = String(bodyAction).slice(0, 20);

    if (!checkRateLimit(rateKey, verifiedUser ? 60 : 30)) {
      done(429, { code: "RATE_LIMIT" });
      return res.status(429).json({
        error: "Too many requests. Please pause a few seconds and try again.",
        code: "RATE_LIMIT",
        requestId
      });
    }

    if (action === "tts") {
      if (!text || !String(text).trim()) {
        done(400, { code: "NO_TEXT" });
        return res.status(400).json({ error: "Text is required for TTS synthesis.", code: "NO_TEXT", requestId });
      }
      const audio = await synthesizeNeuralAudio(text, voiceName, 5500);
      done(200, { audio: Boolean(audio) });
      if (!audio) return res.status(200).json({ audioBase64: null, fallback: true });
      return res.status(200).json(audio);
    }

    if (action === "live_turn") {
      const result = await generateTextReply({
        messages,
        mode: mode || "HAD LIVE VOICE",
        customInstructions,
        image: null,
        isVoiceTurn: true
      });
      const audio = await synthesizeNeuralAudio(result.reply, voiceName, 3800);
      done(200, { model: result.model, attempts: result.attempts.length, audio: Boolean(audio) });
      return res.status(200).json({
        reply: result.reply,
        audioBase64: audio?.audioBase64 || null,
        mimeType: audio?.mimeType || null
      });
    }

    const result = await generateTextReply({
      messages,
      mode,
      customInstructions,
      image,
      isVoiceTurn: false
    });

    done(200, { model: result.model, attempts: result.attempts.length });
    return res.status(200).json({ reply: result.reply });
  } catch (err) {
    if (err instanceof AiError) {
      done(err.status, { code: err.code, attempts: err.attempts });
      return res.status(err.status).json({ error: err.message, code: err.code, requestId });
    }
    logEvent("server_error", { id: requestId, action, message: String(err?.message || err).slice(0, 300) });
    done(500, { code: "SERVER_ERROR" });
    return res.status(500).json({
      error: "Something went wrong on the server. Please try again.",
      code: "SERVER_ERROR",
      requestId
    });
  }
}
