const GEMINI_MODELS = [
  "gemini-2.5-flash-lite",
  "gemini-3.5-flash-lite",
  "gemini-2.5-flash",
  "gemini-3-flash-preview",
];
const TG_HOST = atob("aHR0cHM6Ly9hcGkudGVsZWdyYW0ub3Jn");
const GEMINI_HOST = atob("aHR0cHM6Ly9nZW5lcmF0aXZlbGFuZ3VhZ2UuZ29vZ2xlYXBpcy5jb20=");
const OR_HOST = atob("aHR0cHM6Ly9vcGVucm91dGVyLmFpL2FwaS92MS9jaGF0L2NvbXBsZXRpb25z");

const memoryStore = new Map();

async function tgApi(token, method, payload) {
  const res = await fetch(`${TG_HOST}/bot${token}/${method}`, {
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
  const tgRes = await fetch(`${TG_HOST}/file/bot${token}/${filePath}`);
  const fileBuf = await tgRes.arrayBuffer();

  const uploadUrl = `${GEMINI_HOST}/upload/v1beta/files?uploadType=media&key=${env.GEMINI_API_KEY}`;
  const upRes = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "Content-Type": mimeType,
      "X-Goog-Upload-Protocol": "raw",
    },
    body: fileBuf,
  });
  if (!upRes.ok) {
    throw new Error(`Upload failed (${upRes.status}): ${await upRes.text()}`);
  }
  const upData = await upRes.json();
  return upData.file.uri;
}

async function askOpenRouter(env, prompt) {
  const res = await fetch(OR_HOST, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${env.OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "openrouter/free",
      messages: [{ role: "user", content: prompt }],
      temperature: 0.2,
    }),
  });
  if (!res.ok) {
    throw new Error(`OpenRouter (${res.status}): ${await res.text()}`);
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
    const url = `${GEMINI_HOST}/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`;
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
    lastErr = `${model} (${res.status}): ${await res.text()}`;
    if (res.status !== 404 && res.status !== 503 && res.status !== 429) break;
  }

  if (!fileUri && env.OPENROUTER_API_KEY) {
    return await askOpenRouter(env, prompt);
  }
  throw new Error(`Gemini error: ${lastErr}`);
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
      memoryStore.set(chatKey, "");
      await sendLongReply(token, chatId, "Memory cleared! Send your Race Card PDF or Media Tips PDF.");
      return;
    }

    if (cmd === "/stop" || cmd === "/start" || cmd === "/help") {
      await sendLongReply(
        token,
        chatId,
        "Commands:\n1. Send Race Card / Media Tips PDFs (one by one)\n2. Send Ring Board Photo or type RUN to start the 5-agent debate\n3. Send /clear to reset memory"
      );
      return;
    }

    let savedCard = memoryStore.get(chatKey) || "";

    if (msg.document?.mime_type === "application/pdf") {
      const fileName = msg.document.file_name || "PDF";
      await sendLongReply(token, chatId, `Uploading & reading ${fileName}...`);
      const fileUri = await uploadTgFileToGemini(env, token, msg.document.file_id, "application/pdf");
      const extracted = await askGemini(
        env,
        "Summarize this racing PDF into compact, structured lines per race (Race #, Horse #, Name, Wt, Draw, Jockey/Trainer, form/steward notes, odds, and top media tips).",
        fileUri,
        "application/pdf"
      );
      savedCard = `${savedCard}\n\n--- ${fileName} ---\n${extracted}`.trim();
      memoryStore.set(chatKey, savedCard);
      await sendLongReply(
        token,
        chatId,
        `Saved ${fileName} (${savedCard.length} chars). Send next PDF, or send a Ring Board Photo / type RUN!`
      );
      return;
    }

    let liveUpdate = text;
    if (msg.photo) {
      await sendLongReply(token, chatId, "Reading ring board photo & convening all 5 agents...");
      const bestPhoto = (msg.photo || []).pop();
      const fileUri = await uploadTgFileToGemini(env, token, bestPhoto.file_id, "image/jpeg");
      const boardText = await askGemini(
        env,
        "Transcribe every race number, horse number, horse name, live win/place odds, and handwritten note from this betting board photo accurately.",
        fileUri,
        "image/jpeg"
      );
      liveUpdate = `LIVE RING BOARD PHOTO:\n${boardText}\n${text}`.trim();
    } else {
      if (!savedCard && text.length < 30) {
        await sendLongReply(token, chatId, "No Race Card PDF saved in memory yet! Please forward your PDF first, then type RUN.");
        return;
      }
      await sendLongReply(token, chatId, "Convening all 5 agents (Flash-Lite + Free OpenRouter)...");
    }

    const fullData = `${savedCard ? `SAVED RACE CARD & MEDIA TIPS:\n${savedCard}\n\n` : ""}LATEST UPDATE:\n${liveUpdate}`.trim();

    const [oddsReport, jockeyReport, integrityReport, darkhorseReport] = await Promise.all([
      askGemini(env, `You are the ODDS & BOOKMAKER ANALYST. Calculate implied probabilities (1 / decimal odds), compare night vs live ring odds, and find mathematical value picks.\n\nDATA:\n${fullData}`),
      askGemini(env, `You are the JOCKEY & TRAINER SPECIALIST. Score top contenders based on jockey skill, weight allowances, barrier draw, and trainer intent.\n\nDATA:\n${fullData}`),
      askGemini(env, `You are the INTEGRITY & ANOMALY SCOUT. Flag suspicious market favorites with weak media support, sharp late odds drifts, steward fines, or non-trier red flags.\n\nDATA:\n${fullData}`),
      askGemini(env, `You are the DARK HORSE HUNTER. Identify overlooked longshots with hidden upside (rating/class drops, strong closing speed, or apprentice weight relief).\n\nDATA:\n${fullData}`),
    ]);

    const finalVerdict = await askFreeModerator(
      env,
      `You are the DEVIL'S ADVOCATE MODERATOR. Cross-examine all 4 specialist reports below.
1. Attack every weak assumption and expose contradictions between live ring odds, steward flags, and tipsters.
2. Output a crisp, logical race-by-race final ranking with clear reasoning and risk warnings.

1. ODDS REPORT:\n${oddsReport}\n\n2. JOCKEY & TRAINER REPORT:\n${jockeyReport}\n\n3. INTEGRITY & ANOMALY FLAGS:\n${integrityReport}\n\n4. DARK HORSE REPORT:\n${darkhorseReport}`
    );

    await sendLongReply(token, chatId, finalVerdict);
  } catch (err) {
    await sendLongReply(token, chatId, `Error: ${String(err)}`);
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method !== "POST") {
      return new Response("5-Agent Racing Council Online on Cloudflare Workers!");
    }
    const update = await request.json();
    ctx.waitUntil(processUpdate(env, update));
    return new Response("OK");
  },
};
