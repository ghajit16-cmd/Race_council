
const MODELS = ["gemini-2.5-flash-lite", "gemini-3.5-flash-lite", "gemini-2.5-flash", "gemini-3-flash-preview"];
const TG = atob("aHR0cHM6Ly9hcGkudGVsZWdyYW0ub3Jn");
const GEM = atob("aHR0cHM6Ly9nZW5lcmF0aXZlbGFuZ3VhZ2UuZ29vZ2xlYXBpcy5jb20=");
const OR = atob("aHR0cHM6Ly9vcGVucm91dGVyLmFpL2FwaS92MS9jaGF0L2NvbXBsZXRpb25z");

const getMem = async (env, k) => (env.RACE_MEMORY ? (await env.RACE_MEMORY.get(k)) || "" : "");
const setMem = async (env, k, v) => env.RACE_MEMORY && env.RACE_MEMORY.put(k, v, { expirationTtl: 86400 });

async function tg(tok, m, body) {
  const r = await fetch(TG + "/bot" + tok + "/" + m, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.json();
}

async function reply(tok, id, txt) {
  for (let i = 0; i < txt.length; i += 4000) {
    await tg(tok, "sendMessage", { chat_id: id, text: txt.slice(i, i + 4000) });
  }
}

async function uploadFile(env, tok, fileId, mime) {
  const info = await tg(tok, "getFile", { file_id: fileId });
  const fileRes = await fetch(TG + "/file/bot" + tok + "/" + info.result.file_path);
  const up = await fetch(GEM + "/upload/v1beta/files?uploadType=media&key=" + env.GEMINI_API_KEY, {
    method: "POST",
    headers: { "Content-Type": mime, "X-Goog-Upload-Protocol": "raw" },
    body: await fileRes.arrayBuffer(),
  });
  if (!up.ok) throw new Error("Upload " + up.status + ": " + (await up.text()));
  return (await up.json()).file.uri;
}

async function askOR(env, prompt) {
  const r = await fetch(OR, {
    method: "POST",
    headers: { "Authorization": "Bearer " + env.OPENROUTER_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "openrouter/free", messages: [{ role: "user", content: prompt }], temperature: 0.2 }),
  });
  if (!r.ok) throw new Error("OR " + r.status + ": " + (await r.text()));
  return (await r.json()).choices?.at(0)?.message?.content || "";
}

async function askGem(env, prompt, uri = null, mime = null) {
  const parts = [{ text: prompt }];
  if (uri && mime) parts.push({ file_data: { mime_type: mime, file_uri: uri } });
  const body = JSON.stringify({ contents: [{ parts }], generationConfig: { temperature: 0.2 } });
  let err = "";
  for (const m of MODELS) {
    const r = await fetch(GEM + "/v1beta/models/" + m + ":generateContent?key=" + env.GEMINI_API_KEY, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    if (r.ok) return (await r.json()).candidates?.at(0)?.content?.parts?.at(0)?.text || "";
    err = m + " (" + r.status + "): " + (await r.text());
    if (r.status !== 404 && r.status !== 503 && r.status !== 429) break;
  }
  if (!uri && env.OPENROUTER_API_KEY) return askOR(env, prompt);
  throw new Error("Gemini: " + err);
}

async function askMod(env, prompt) {
  if (env.OPENROUTER_API_KEY) {
    try {
      const out = await askOR(env, prompt);
      if (out) return out;
    } catch (_) {}
  }
  return askGem(env, prompt);
}

async function runCouncil(env, data, isSingleRace) {
  const scope = isSingleRace ? "ONLY the single race shown in the live ring board" : "ALL races on the card";
  const [odds, jock, anom, dark] = await Promise.all([
    askGem(env, "ODDS ANALYST: Analyze " + scope + ". Compute implied probabilities, compare morning vs live odds, flag steamers/drifters.\n\n" + data),
    askGem(env, "JOCKEY & TRAINER SPECIALIST: Analyze " + scope + ". Score jockey skill, allowances, draw, and trainer intent.\n\n" + data),
    askGem(env, "INTEGRITY SCOUT: Analyze " + scope + ". Flag false favorites, late drifts, steward notes, or suspicious plunges.\n\n" + data),
    askGem(env, "DARK HORSE HUNTER: Analyze " + scope + ". Spot overlooked value runners with class/rating drops or support.\n\n" + data),
  ]);
  const modPrompt = (isSingleRace
    ? "DEVIL'S ADVOCATE MODERATOR: Focus STRICTLY on the SINGLE RACE in the live board. Highlight biggest odds fluctuations vs morning data, attack weak assumptions across all 4 reports, and output Top 3 ranking, Win/Place value call, and Risk Warning for THIS RACE ONLY."
    : "DEVIL'S ADVOCATE MODERATOR: Cross-examine all 4 reports across EVERY race. Expose contradictions between odds, steward notes, and tips. Output per race: Top 3 Ranking, Key Conflict, and Risk Level (LOW/MEDIUM/HIGH).")
    + "\n\nODDS:\n" + odds + "\n\nJOCKEY:\n" + jock + "\n\nINTEGRITY:\n" + anom + "\n\nDARK HORSE:\n" + dark;
  return askMod(env, modPrompt);
}

async function handle(env, upd) {
  const msg = upd.message;
  const id = msg?.chat?.id;
  if (!id) return;
  const tok = env.TELEGRAM_TOKEN;
  const txt = (msg.text || msg.caption || "").trim();
  const cmd = txt.toLowerCase();
  const key = String(id);

  try {
    if (cmd === "/clear") {
      await setMem(env, key, "");
      return reply(tok, id, "KV Memory cleared! Send morning PDFs one by one.");
    }
    if (cmd === "/stop" || cmd === "/start" || cmd === "/help") {
      return reply(tok, id, "1. Send PDFs one by one\n2. Type RUN for full-card overview\n3. Send Ring Board Photo for single-race fluctuation\n4. /clear to reset");
    }

    let card = await getMem(env, key);

    if (msg.document?.mime_type === "application/pdf") {
      const name = msg.document.file_name || "PDF";
      await reply(tok, id, "Indexing " + name + " into KV...");
      const uri = await uploadFile(env, tok, msg.document.file_id, "application/pdf");
      const ext = await askGem(env, "Extract every race separated by '=== RACE X ==='. Include Race #, Horse #, Name, Wt, Draw, Jockey/Trainer, steward/form notes, morning odds, and media tips concisely.", uri, "application/pdf");
      card = (card + "\n\n--- " + name + " ---\n" + ext).trim();
      await setMem(env, key, card);
      return reply(tok, id, "Saved " + name + " (" + card.length + " chars). Send next PDF or type RUN!");
    }

    if (msg.photo) {
      await reply(tok, id, "Reading live board & analyzing THIS RACE ONLY...");
      const uri = await uploadFile(env, tok, msg.photo.at(-1).file_id, "image/jpeg");
      const board = await askGem(env, "Identify the EXACT Race Number on this betting board, then transcribe every Horse #, Name, Live Win/Place Odds, and movement markers.", uri, "image/jpeg");
      const ctxData = "SAVED MORNING CARD (Extract ONLY matching race):\n" + (card || "None") + "\n\nLIVE RING BOARD:\n" + board + "\n" + txt;
      return reply(tok, id, await runCouncil(env, ctxData, true));
    }

    if (!card && txt.length < 30) return reply(tok, id, "No PDFs in KV memory yet! Send your PDF first, then type RUN.");
    await reply(tok, id, "Convening all 5 agents for FULL-CARD overview...");
    return reply(tok, id, await runCouncil(env, (card ? "SAVED CARD:\n" + card + "\n\n" : "") + "REQUEST:\n" + txt, false));
  } catch (e) {
    await reply(tok, id, "Error: " + String(e));
  }
}

export default {
  async fetch(req, env, ctx) {
    if (req.method !== "POST") return new Response("5-Agent Racing Council Online!");
    ctx.waitUntil(handle(env, await req.json()));
    return new Response("OK");
  },
};
