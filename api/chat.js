   export default async function handler(req, res) {
     if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

     const { messages = [], mode = "Smart Assistant", customInstructions = "", image = null } = req.body || {};
     const apiKey = process.env.GEMINI_API_KEY;
     if (!apiKey) return res.status(500).json({ error: "Server key missing" });

     const contents = messages.map((m, idx) => {
       const parts = [{ text: m.content }];
       if (image && idx === messages.length - 1 && m.role === "user") {
         parts.push({ inlineData: { mimeType: image.mimeType, data: image.data } });
       }
       return { role: m.role === "user" ? "user" : "model", parts };
     });

     const systemText = `You are HAD SUPER INTELLIGENT operating in ${mode} mode. ${customInstructions}`.trim();

     for (const model of ["gemini-3.5-flash-lite", "gemini-3.8-flash"]) {
       const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
         method: "POST",
         headers: { "Content-Type": "application/json" },
         body: JSON.stringify({
           contents,
           systemInstruction: { parts: [{ text: systemText }] }
         })
       });
       if (r.ok) {
         const data = await r.json();
         const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text;
         if (reply) return res.status(200).json({ reply });
       }
     }
     return res.status(502).json({ error: "AI service busy" });
   }
   

