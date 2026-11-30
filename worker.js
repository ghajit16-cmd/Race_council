
const GEMINI_MODELS = [
  "gemini-2.5-flash-lite",
  "gemini-3.5-flash-lite",
  "gemini-2.5-flash",
  "gemini-3-flash-preview",
];
const TG_HOST = atob("aHR0cHM6Ly9hcGkudGVsZWdyYW0ub3Jn");
const GEMINI_HOST = atob("aHR0cHM6Ly9nZW5lcmF0aXZlbGFuZ3VhZ2UuZ29vZ2xlYXBpcy5jb20=");
const OR_HOST = atob("aHR0cHM6Ly9vcGVucm91dGVyLmFpL2FwaS92MS9jaGF0L2NvbXBsZXRpb25z");

async function getSavedCard(env, chatKey) {
  if (env.RACE_MEMORY) {
    return (await env.RACE_MEMORY.get(chatKey)) || "";
  }
  return "";
}

async function setSavedCard(env, chatKey, text) {
  if (env.RACE_MEMORY) {
    await env.RACE_MEMORY.put(chatKey, text, { expirationTtl: 86400 });
  }
}

async function tgApi(token, method, payload) {
  const res = await fetch(TG_HOST + "/bot" + token + "/" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.json();
}

async function sendLongReply(token, chatId, text) {
  for (let i = 0; i < text.length; i += 4000) {
    await tgApi(token, "sendMessage", { chat_id: chatId, text: text.slice(i, i + 4000) });
  }
}

async function uploadTgFileToGemini(env, token, fileId, mimeType) {
  const info = await tgApi(token, "getFile", { file_id: fileId });
  const filePath = info.result.file_path;
  const tgRes = await fetch(TG_HOST + "/file/bot" + token + "/" + filePath);
  const fileBuf = await tgRes.arrayBuffer();

  const uploadUrl = GEMINI_HOST + "/upload/v1beta/files?uploadType=media&key=" + env.GEMINI_API_KEY;
  const upRes = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "Content-Type": mimeType,
      "X-Goog-Upload-Protocol": "raw",
    },
    body: fileBuf,
  });
  if (!upRes.ok) {
    throw new Error("Upload failed (" + upRes.status + "): " + (await upRes.text()));
  }
  const upData = await upRes.json();
  return upData.file.uri;
}

async function askOpenRouter(env, prompt) {
  const res = await fetch(OR_HOST, {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + env.OPENROUTER_API_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "openrouter/free",
      messages: [{ role: "user", content: prompt }],
      temperature: 0.2,
    }),
  });
  if (!res.ok) {
    throw new Error("OpenRouter (" + res.status + "): " + (await res.text()));
  }
  const data = await res.json();
  const choice = (data.choices || []).shift();
  return choice?.message?.content || "";
}

async function askGemini(env, prompt, fileUri = null, mimeType = null) {
  const parts = [{ text: prompt }];
  if (fileUri && mimeType) {
    parts.push({ file_data: { mime_type: mimeType, file_uri: fileUri } });
  }
  const body = JSON.stringify({
    contents: [{ parts }],
    generationConfig: { temperature: 0.2 },
  });

  let lastErr = "";
  for (const model of GEMINI_MODELS) {
    const url = GEMINI_HOST + "/v1beta/models/" + model + ":generateContent?key=" + env.GEMINI_API_KEY;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    if (res.ok) {
      const data = await res.json();
      const cand = (data.candidates || []).shift();
      const part = (cand?.content?.parts || []).shift();
      return part?.text || "";
    }
    lastErr = model + " (" + res.status + "): " + (await res.text());
    if (res.status !== 404 && res.status !== 503 && res.status !== 429) break;
  }

  if (!fileUri && env.OPENROUTER_API_KEY) {
    return await askOpenRouter(env, prompt);
  }
  throw new Error("Gemini error: " + lastErr);
}

async function askFreeModerator(env, prompt) {
  if (env.OPENROUTER_API_KEY) {
    try {
      const reply = await askOpenRouter(env, prompt);
      if (reply) return reply;
    } catch (_) {}
  }
  return await askGemini(env, prompt);
}

async function processUpdate(env, update) {
  const msg = update.message;
  const chatId = msg?.chat?.id;
  if (!chatId) return;

  const token = env.TELEGRAM_TOKEN;
  const text = (msg.text || msg.caption || "").trim();
  const cmd = text.toLowerCase();
  const chatKey = String(chatId);

  try {
    if (cmd === "/clear") {
      await setSavedCard(env, chatKey, "");
      await sendLongReply(token, chatId, "KV Memory cleared! Send your morning Race Card & Media Tips PDFs one by one.");
      return;
    }

    if (cmd === "/stop" || cmd === "/start" || cmd === "/help") {
      await sendLongReply(
        token,
        chatId,
        "Race-Day Workflow:\n1. Morning: Send PDFs one by one (stored in KV all day)\n2. Type RUN: Get overall prediction for ALL races\n3. Live Races: Send a Ring Board Photo for single-race fluctuation analysis\n4. Send /clear to wipe memory for the next race day"
      );
      return;
    }

    let savedCard = await getSavedCard(env, chatKey);

    if (msg.document?.mime_type === "application/pdf") {
      const fileName = msg.document.file_name || "PDF";
      await sendLongReply(token, chatId, "Uploading & indexing " + fileName + " into KV storage...");
      const fileUri = await uploadTgFileToGemini(env, token, msg.document.file_id, "application/pdf");
      const extracted = await askGemini(
        env,
        "Extract every race clearly separated by '=== RACE X ===' headers. Include Race #, Horse #, Name, Weight, Draw, Jockey/Trainer, form/steward notes, morning odds, and media tips concisely.",
        fileUri,
        "application/pdf"
      );
      savedCard = (savedCard + "\n\n--- " + fileName + " ---\n" + extracted).trim();
      await setSavedCard(env, chatKey, savedCard);
      await sendLongReply(
        token,
        chatId,
        "Saved " + fileName + " to permanent KV (" + savedCard.length + " chars). Send next PDF, or type RUN for the full-card overview!"
      );
      return;
    }

    if (msg.photo) {
      await sendLongReply(token, chatId, "Reading live ring board & analyzing THIS RACE ONLY...");
      const bestPhoto = (msg.photo || []).pop();
      const fileUri = await uploadTgFileToGemini(env, token, bestPhoto.file_id, "image/jpeg");
      const boardText = await askGemini(
        env,
        "Identify the EXACT Race Number shown on this live betting board, then transcribe every Horse #, Horse Name, Live Win/Place Odds, and any market movement markers accurately.",
        fileUri,
        "image/jpeg"
      );

      const singleRaceContext = "MORNING SAVED CARD & MEDIA TIPS (Extract ONLY the matching race):\n" + (savedCard || "None saved.") + "\n\nLIVE RING BOARD SNAPSHOT (THIS RACE ONLY):\n" + boardText + "\n" + text;

      const [oddsReport, jockeyReport, integrityReport, darkhorseReport] = await Promise.all([
        askGemini(env, "You are the ODDS & BOOKMAKER ANALYST. Analyze ONLY the single race shown in the live ring board. Compare morning/card odds vs live ring odds, calculate implied probabilities, and identify sharp steamers or drifters.\n\nDATA:\n" + singleRaceContext),
        askGemini(env, "You are the JOCKEY & TRAINER SPECIALIST. Analyze ONLY the single race shown in the live ring board based on jockey skill, weight allowances, draw, and trainer intent.\n\nDATA:\n" + singleRaceContext),
        askGemini(env, "You are the INTEGRITY & ANOMALY SCOUT. Analyze ONLY the single race shown in the live ring board. Flag false favorites, late odds drifts, steward flags, or suspicious market plunges.\n\nDATA:\n" + singleRaceContext),
        askGemini(env, "You are the DARK HORSE HUNTER. Analyze ONLY the single race shown in the live ring board for overlooked value runners backed by class/rating drops or live ring support.\n\nDATA:\n" + singleRaceContext),
      ]);

      const modPrompt = [
        "You are the DEVIL'S ADVOCATE MODERATOR. Focus STRICTLY on the SINGLE RACE shown in the live ring board (do NOT analyze other races).",
        "- Highlight the biggest odds fluctuations between morning data and the live ring board.",
        "- Cross-examine all 4 specialist reports below and attack weak assumptions.",
        "- Give a final Top 3 ranking, Win/Place value call, and Risk Warning for THIS RACE ONLY.",
        "",
        "ODDS FLUCTUATION REPORT:",
        oddsReport,
        "",
        "JOCKEY & TRAINER REPORT:",
        jockeyReport,
        "",
        "INTEGRITY & ANOMALY FLAGS:",
        integrityReport,
        "",
        "DARK HORSE REPORT:",
        darkhorseReport,
      ].join("\n");

      const finalVerdict = await askFreeModerator(env, modPrompt);
      await sendLongReply(token, chatId, finalVerdict);
      return;
    }

    if (!savedCard && text.length < 30) {
      await sendLongReply(token, chatId, "No PDFs saved in KV memory yet! Forward your morning PDFs first, then type RUN.");
      return;
    }

    await sendLongReply(token, chatId, "Convening all 5 agents for FULL-CARD morning overview...");
    const fullData = (savedCard ? "SAVED RACE CARD & MEDIA TIPS:\n" + savedCard + "\n\n" : "") + "USER REQUEST:\n" + text;

    const [oddsReport, jockeyReport, integrityReport, darkhorseReport] = await Promise.all([
      askGemini(env, "You are the ODDS & BOOKMAKER ANALYST. Across ALL races on the card, calculate implied probabilities and highlight early value picks.\n\nDATA:\n" + fullData),
      askGemini(env, "You are the JOCKEY & TRAINER SPECIALIST. Across ALL races on the card, score top contenders based on jockey bookings, weight allowances, barrier draw, and trainer intent.\n\nDATA:\n" + fullData),
      askGemini(env, "You are the INTEGRITY & ANOMALY SCOUT. Across ALL races on the card, flag vulnerable morning favorites with weak media consensus, steward fines, or injury notes.\n\nDATA:\n" + fullData),
      askGemini(env, "You are the DARK HORSE HUNTER. Across ALL races on the card, identify overlooked longshots with hidden upside.\n\nDATA:\n" + fullData),
    ]);

    const fullModPrompt = [
      "You are the DEVIL'S ADVOCATE MODERATOR. Provide an OVERALL FULL-CARD PREDICTION covering EVERY race.",
      "- Cross-examine all 4 specialist reports and expose contradictions between morning odds, steward notes, and media tips.",
      "- For each race, output: Top 3 Ranking, Key Conflict, and Risk Level (LOW / MEDIUM / HIGH).",
      "",
      "ODDS REPORT:",
    oddsReport,
      "",
      "JOCKEY & TRAINER REPORT:",
    jockeyReport,
      "",
      "INTEGRITY & ANOMALY FLAGS:",
    integrityReport,
      "",
      "DARK HORSE REPORT:",
    darkhorseReport,
      ].join("\n");
    const finalVerdict = await askFreeModerator(env, fullModPrompt);
    await sendLongReply(token, chatId, finalVerdict);
    } catch (err) {
    await sendLongReply(token, chatId, "Error: " + String(err));
    }
    }
    export default {
    async fetch(request, env, ctx) {
    if (request.method !== "POST") {
    return new Response("5-Agent Racing Council (KV + Single-Race Live Mode) Online!");
    }
    const update = await request.json();
    ctx.waitUntil(processUpdate(env, update));
    return new Response("OK");
    },
    };
