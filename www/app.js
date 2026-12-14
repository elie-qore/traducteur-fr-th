// Traducteur vocal FR ⇄ TH — Gemini Live (voix → voix en temps réel)
// Le micro est envoyé en continu à Google pendant que tu parles ; dès la fin de ta phrase,
// Gemini Live dit la traduction d'un trait (environ 1 s après).
// (gemini-4-live-translate est plus rapide mais sa voix hésite en cours de phrase.)

const LIVE_MODEL = "models/gemini-4-live";
const WS_URL = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

const VOICES = [
  ["Kore", "femme, posée"], ["Aoede", "femme, légère"], ["Leda", "femme, jeune"], ["Despina", "femme, douce"],
  ["Puck", "homme, enjoué"], ["Charon", "homme, informatif"], ["Fenrir", "homme, dynamique"], ["Orus", "homme, ferme"],
];

// ---------- Réglages ----------
const DEFAULTS = { apiKey: "", particle: "ครับ", voiceTh: "Kore", voiceFr: "Puck" };
const settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem("frth-settings-live") || "{}") };
const saveSettings = () => localStorage.setItem("frth-settings-live", JSON.stringify(settings));

const DIRS = {
  "fr-th": { target: "th", dstLang: "th-TH" },
  "th-fr": { target: "fr", dstLang: "fr-FR" },
};

// Détection de fin de parole (côté téléphone)
const SILENCE_MS = 700;      // fin de phrase après 0,7 s de silence
const NO_SPEECH_MS = 8000;   // personne n'a parlé
const MAX_MS = 45000;        // durée max d'une prise de parole
const NOISE_LEVEL = 0.015;   // seuil de voix (RMS)
const TAIL_IDLE_MS = 1500;   // après la fin de parole : terminé quand plus aucun son n'arrive
const TAIL_MAX_MS = 10000;

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);
const conv = $("conversation");
const statusEl = $("status");
const btns = { "fr-th": $("btn-fr"), "th-fr": $("btn-th") };
const dlg = $("settings");

function setStatus(text) {
  statusEl.textContent = text || "";
  statusEl.classList.toggle("hidden", !text);
}

// ---------- Audio ----------
let audioCtx = null;
function getAudioCtx() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === "suspended") audioCtx.resume();
  return audioCtx;
}

// Petit "worklet" qui transmet les échantillons du micro au fil de l'eau.
const WORKLET_SRC = `
class Tap extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    this.port.postMessage(ch ? ch.slice(0) : new Float32Array(128)); // silence si la source s'arrête
    return true;
  }
}
registerProcessor("tap", Tap);`;
let workletReady = null;
function ensureWorklet(ctx) {
  if (!workletReady) {
    const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: "application/javascript" }));
    workletReady = ctx.audioWorklet.addModule(url);
  }
  return workletReady;
}

// Rééchantillonne vers 16 kHz et convertit en PCM 16 bits.
function makeResampler(inRate) {
  const ratio = inRate / 16000;
  let pos = 0;
  let prev = 0;
  return (input) => {
    const out = [];
    while (pos < input.length) {
      const i = Math.floor(pos);
      const frac = pos - i;
      const a = i === 0 ? prev : input[i - 1];
      const b = input[i];
      out.push(a + (b - a) * frac);
      pos += ratio;
    }
    pos -= input.length;
    prev = input[input.length - 1];
    const pcm = new Int16Array(out.length);
    for (let k = 0; k < out.length; k++) pcm[k] = Math.max(-1, Math.min(1, out[k])) * 0x7fff;
    return pcm;
  };
}

// Lecture du PCM reçu (24 kHz) en continu ; garde tout pour la réécoute.
// Google envoie l'audio au rythme exact de la lecture (morceaux de 0,25 s) : sans réserve,
// le moindre retard réseau crée un trou. On garde donc une petite avance (JITTER_S) au
// démarrage et après chaque coupure.
const JITTER_S = 0.3;
let currentPlayer = null;
function createPcmPlayer(ctx) {
  const parts = [];
  let rate = 24000;
  let nextTime = 0;
  const sources = [];
  const player = {
    stopped: false,
    push(samples, sampleRate = 24000) {
      if (player.stopped) return;
      rate = sampleRate;
      parts.push(samples);
      const buf = ctx.createBuffer(1, samples.length, sampleRate);
      buf.copyToChannel(samples, 0);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      if (nextTime < ctx.currentTime + 0.02) nextTime = ctx.currentTime + JITTER_S; // démarrage ou coupure : on refait une réserve
      src.start(nextTime);
      nextTime += buf.duration;
      sources.push(src);
    },
    stop() {
      player.stopped = true;
      sources.forEach((s) => { try { s.stop(); } catch {} });
    },
    endTime: () => nextTime,
    samples() {
      const total = parts.reduce((n, p) => n + p.length, 0);
      if (!total) return null;
      const all = new Float32Array(total);
      let o = 0;
      for (const p of parts) { all.set(p, o); o += p.length; }
      return { samples: all, rate };
    },
  };
  return player;
}

function isSilent(samples) {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length) < 0.003;
}

function pcm16ToFloat32(buffer) {
  const view = new DataView(buffer);
  const out = new Float32Array(buffer.byteLength >> 1);
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}
function base64ToArrayBuffer(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}
function int16ToBase64(pcm) {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// ---------- Session de traduction en direct ----------
let session = null;

function interpreterPrompt(dir) {
  if (dir === "fr-th") {
    const p = settings.particle;
    const politeness = p === "ค่ะ"
      ? "The speaker is a woman: use ดิฉัน for I and the polite particle ค่ะ (never ครับ)."
      : p === "ครับ"
        ? "The speaker is a man: use ผม for I and the polite particle ครับ (never ค่ะ)."
        : "Use a neutral polite register without gendered particles.";
    return `You are a voice interpreter, not a participant in the conversation. You hear a French speaker. Repeat what they said in Thai, in the first person, exactly as if you were the speaker saying it yourself (French "je voudrais un café" -> Thai "ผมขอกาแฟหนึ่งแก้วครับ"). ${politeness} Keep names, numbers, prices and places exact. If they ask a question, say the question in Thai; never answer it. Never reply, acknowledge, greet or add anything. Output only the Thai translation, spoken naturally.`;
  }
  return "You are a voice interpreter, not a participant in the conversation. You hear a Thai speaker. Repeat what they said in French, in the first person, exactly as if you were the speaker saying it yourself. Keep names, numbers, prices and places exact. If they ask a question, say the question in French; never answer it. Never reply, acknowledge, greet or add anything. Output only the French translation, spoken naturally.";
}

function buildSetup(dir) {
  const voice = (dir === "fr-th" ? settings.voiceTh : settings.voiceFr) || (dir === "fr-th" ? "Kore" : "Puck");
  return {
    setup: {
      model: LIVE_MODEL,
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
      },
      systemInstruction: { parts: [{ text: interpreterPrompt(dir) }] },
      realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: 500 } },
    },
  };
}

// sourceOverride : nœud audio à traduire à la place du micro (mode test)
async function startSession(dir, sourceOverride) {
  if (!settings.apiKey) {
    setStatus("🔑 Ajoute d'abord ta clé API Google dans les réglages.");
    openSettings();
    return;
  }
  const ctx = getAudioCtx();
  stopPlayback();

  const s = {
    dir, ws: null, ready: false, queue: [], phase: "listening",
    stream: null, node: null, src: null, mute: null, timers: [],
    heardVoice: false, lastAudioIn: 0, t0: performance.now(), tEndSpeech: 0, tFirstAudio: 0,
    player: createPcmPlayer(ctx), silentChunks: [], held: [], entry: { dir, src: "", dst: "", audio: null }, el: null,
  };
  session = s;
  currentPlayer = s.player;
  setButtons(dir);
  setStatus(dir === "fr-th" ? "🎙️ Parle en français…" : "🎙️ พูดได้เลยครับ/ค่ะ…");

  // 1) Micro (ou source de test)
  try {
    await ensureWorklet(ctx);
    if (sourceOverride) {
      s.src = sourceOverride;
    } else {
      s.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      s.src = ctx.createMediaStreamSource(s.stream);
    }
  } catch {
    endSession(s, "❌ Accès au micro refusé. Autorise-le dans les réglages du navigateur.");
    return;
  }
  if (session !== s) return cleanup(s);

  // 2) Connexion à Google (l'audio est mis en attente pendant la connexion)
  s.ws = new WebSocket(`${WS_URL}?key=${encodeURIComponent(settings.apiKey)}`);
  s.ws.onopen = () => s.ws.send(JSON.stringify(buildSetup(dir)));
  s.ws.onmessage = async (ev) => {
    const text = typeof ev.data === "string" ? ev.data : await ev.data.text();
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    onServerMessage(s, msg);
  };
  s.ws.onclose = (ev) => {
    if (s.phase === "closed") return;
    const reason = ev.reason || "";
    if (!s.entry.dst) {
      const msg = /api key/i.test(reason) ? "Clé API invalide. Vérifie-la dans les réglages."
        : reason ? `Connexion Google fermée : ${reason}` : "Connexion Google impossible. Vérifie internet.";
      endSession(s, "⚠️ " + msg);
    } else endSession(s);
  };

  // 3) Capture : rééchantillonnage, envoi par paquets de 100 ms, détection de fin de parole
  const resample = makeResampler(ctx.sampleRate);
  let pending = [];
  let pendingLen = 0;
  let silenceSince = 0;
  s.node = new AudioWorkletNode(ctx, "tap");
  s.node.port.onmessage = ({ data: frame }) => {
    if (s.phase !== "listening") return;
    let sum = 0;
    for (const v of frame) sum += v * v;
    const rms = Math.sqrt(sum / frame.length);
    const now = performance.now();
    if (rms > NOISE_LEVEL) { s.heardVoice = true; silenceSince = 0; }
    else if (!silenceSince) silenceSince = now;

    const pcm = resample(frame);
    pending.push(pcm); pendingLen += pcm.length;
    if (pendingLen >= 1600) { // 100 ms à 16 kHz
      const chunk = new Int16Array(pendingLen);
      let o = 0;
      for (const p of pending) { chunk.set(p, o); o += p.length; }
      pending = []; pendingLen = 0;
      sendAudio(s, chunk);
    }

    if (s.heardVoice && silenceSince && now - silenceSince > SILENCE_MS) { s.tEndSpeech = silenceSince; finishSpeaking(s); }
    else if (!s.heardVoice && now - s.t0 > NO_SPEECH_MS) endSession(s, "🤫 Rien entendu, réessaie.");
    else if (now - s.t0 > MAX_MS) finishSpeaking(s);
  };
  s.src.connect(s.node);
  // le worklet doit être relié à la sortie pour tourner : on passe par un gain nul
  s.mute = ctx.createGain();
  s.mute.gain.value = 0;
  s.node.connect(s.mute).connect(ctx.destination);
}

function sendAudio(s, pcm) {
  const msg = JSON.stringify({ realtimeInput: { audio: { data: int16ToBase64(pcm), mimeType: "audio/pcm;rate=16000" } } });
  if (s.ready && s.ws.readyState === WebSocket.OPEN) s.ws.send(msg);
  else s.queue.push(msg);
}

function onServerMessage(s, msg) {
  if (msg.setupComplete) {
    s.ready = true;
    for (const m of s.queue) s.ws.send(m);
    s.queue = [];
    if (s.phase === "tail") s.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
    return;
  }
  const sc = msg.serverContent;
  if (!sc) return;
  if (sc.inputTranscription?.text) {
    s.entry.src += sc.inputTranscription.text;
    renderEntry(s);
  }
  if (sc.outputTranscription?.text) {
    s.entry.dst += sc.outputTranscription.text;
    renderEntry(s);
  }
  for (const part of sc.modelTurn?.parts || []) {
    const d = part.inlineData;
    if (d?.data && s.phase !== "closed") {
      const rate = Number((d.mimeType || "").match(/rate=(\d+)/)?.[1]) || 24000;
      const samples = pcm16ToFloat32(base64ToArrayBuffer(d.data));
      // Google continue d'envoyer du silence après la traduction : on le met de côté et on ne
      // le joue que si de la voix suit (pauses naturelles entre les mots).
      if (isSilent(samples)) { s.silentChunks.push([samples, rate]); continue; }
      if (!s.lastAudioIn) s.silentChunks = []; // pas de silence avant la première syllabe
      for (const [sil, r] of s.silentChunks) s.player.push(sil, r);
      s.silentChunks = [];
      s.lastAudioIn = performance.now();
      playOrHold(s, samples, rate);
    }
  }
  if (sc.turnComplete && s.phase === "tail") endSession(s);
}

// Si de l'audio arrive pendant que la personne parle encore, on le garde pour la fin de la phrase.
function playOrHold(s, samples, rate) {
  const trimmed = samples;
  if (s.phase === "listening") { s.held.push([trimmed, rate]); return; }
  if (!s.tFirstAudio) s.tFirstAudio = performance.now();
  s.player.push(trimmed, rate);
  setStatus("🔊 …");
}

// Fin de la prise de parole : on coupe le micro, on joue la réserve et on attend la fin.
function finishSpeaking(s) {
  if (s.phase !== "listening") return;
  s.phase = "tail";
  if (!s.tEndSpeech) s.tEndSpeech = performance.now();
  stopCapture(s);
  setButtons(null);
  if (s.held.length) {
    s.tFirstAudio = performance.now();
    for (const [x, r] of s.held) s.player.push(x, r);
    s.held = [];
    setStatus("🔊 …");
  } else if (!s.entry.dst) setStatus(s.dir === "fr-th" ? "⏳ Traduction…" : "⏳ กำลังแปล…");
  if (s.ready && s.ws?.readyState === WebSocket.OPEN) s.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
  const tStart = performance.now();
  s.timers.push(setInterval(() => {
    const now = performance.now();
    if ((s.lastAudioIn && now - s.lastAudioIn > TAIL_IDLE_MS) || now - tStart > TAIL_MAX_MS) endSession(s);
  }, 200));
}

function stopCapture(s) {
  try { s.src?.disconnect(); } catch {}
  try { s.node?.disconnect(); s.mute?.disconnect(); } catch {}
  s.stream?.getTracks().forEach((t) => t.stop());
}

function cleanup(s) {
  stopCapture(s);
  s.timers.forEach(clearInterval);
  if (s.ws && s.ws.readyState <= WebSocket.OPEN) { try { s.ws.close(1000); } catch {} }
}

function endSession(s, message) {
  if (s.phase === "closed") return;
  s.phase = "closed";
  cleanup(s);
  s.entry.audio = s.player.samples();
  if (s.el) {
    if (s.entry.dst) {
      s.el.querySelector(".replay").hidden = !s.entry.audio;
    } else if (message?.startsWith("⚠️")) {
      const dst = s.el.querySelector(".dst");
      dst.className = "dst error";
      dst.textContent = message;
    } else {
      s.el.remove();
    }
  } else if (message?.startsWith("⚠️")) {
    renderEntry(s);
    const dst = s.el.querySelector(".dst");
    dst.className = "dst error";
    dst.textContent = message;
  }
  if (s.entry.dst) history.push(s.entry);
  if (session === s) {
    session = null;
    setButtons(null);
    setStatus(message && !message.startsWith("⚠️") ? message : "");
  }
}

// ---------- Interface ----------
const history = [];

function setButtons(listeningDir) {
  for (const [dir, b] of Object.entries(btns)) {
    b.classList.toggle("listening", dir === listeningDir);
    b.disabled = !!listeningDir && dir !== listeningDir;
  }
  $("btn-conv").disabled = !!listeningDir;
}

function renderEntry(s) {
  $("empty")?.remove();
  if (!s.el) {
    const el = document.createElement("div");
    el.className = `bubble ${s.dir}`;
    el.innerHTML = `<div class="src"></div><div class="dst pending">…</div>
      <div class="tools"><button class="replay" hidden>🔊 Réécouter</button></div>`;
    const entry = s.entry;
    el.querySelector(".replay").addEventListener("click", () => replay(entry));
    conv.appendChild(el);
    s.el = el;
  }
  s.el.className = `bubble ${s.dir}`;
  s.el.querySelector(".src").textContent = s.entry.src.trim() || "🎙️ …";
  const dst = s.el.querySelector(".dst");
  if (s.entry.dst.trim()) {
    dst.className = "dst";
    dst.lang = DIRS[s.dir].dstLang;
    dst.textContent = s.entry.dst.trim();
  }
  conv.scrollTop = conv.scrollHeight;
}

function stopPlayback() {
  currentPlayer?.stop();
  currentPlayer = null;
}

function replay(entry) {
  if (!entry.audio || session) return;
  stopPlayback();
  const p = createPcmPlayer(getAudioCtx());
  p.push(entry.audio.samples, entry.audio.rate);
  currentPlayer = p;
}

for (const [dir, btn] of Object.entries(btns)) {
  btn.addEventListener("click", () => {
    getAudioCtx(); // déverrouille l'audio pendant le geste utilisateur (iPhone)
    if (convo) return;
    if (session && session.dir === dir && session.phase === "listening") return finishSpeaking(session);
    if (session && session.phase === "listening") return; // l'autre bouton est actif
    if (session) endSession(session); // traduction précédente encore en cours : on passe à la suite
    startSession(dir);
  });
}

// ---------- Mode conversation ----------
// Une seule connexion qui écoute en continu : Gemini détecte la langue de chaque phrase
// et dit la traduction dans l'autre langue. Le micro est coupé pendant que la traduction
// est lue, pour que le téléphone ne retraduise pas sa propre voix.
const ECHO_GUARD_S = 0.4; // micro encore coupé 0,4 s après la fin de la voix
const THAI_RE = /[\u0E00-\u0E7F]/;
const btnConv = $("btn-conv");
let convo = null;

function conversationPrompt() {
  const p = settings.particle;
  const politeness = p === "ค่ะ"
    ? "The French speaker is a woman: in Thai use ดิฉัน for I and the polite particle ค่ะ (never ครับ)."
    : p === "ครับ"
      ? "The French speaker is a man: in Thai use ผม for I and the polite particle ครับ (never ค่ะ)."
      : "In Thai, use a neutral polite register without gendered particles.";
  return `You are a voice interpreter between a French speaker and a Thai speaker. You are not a participant in the conversation.
- When you hear French, say it in Thai. When you hear Thai, say it in French.
- Translate in the first person, exactly as if you were the speaker saying it yourself (French "je voudrais un café" -> Thai "ผมขอกาแฟหนึ่งแก้วครับ").
- ${politeness}
- If they ask a question, translate the question; never answer it. Never reply, acknowledge, greet or add anything.
- Keep names, numbers, prices and places exact. Output only the translation, spoken naturally.
- If you hear only noise or no clear speech, say nothing.`;
}

async function startConversation(sourceOverride) {
  if (!settings.apiKey) {
    setStatus("🔑 Ajoute d'abord ta clé API Google dans les réglages.");
    return openSettings();
  }
  const ctx = getAudioCtx();
  stopPlayback();
  const c = { active: true, ws: null, ready: false, stream: null, src: null, node: null, mute: null,
    turn: null, failures: 0, lastOpen: 0, playEnd: 0 };
  convo = c;
  btnConv.classList.add("active");
  Object.values(btns).forEach((b) => (b.disabled = true));
  setStatus("💬 Je vous écoute — parlez en français ou en thaï");

  try {
    await ensureWorklet(ctx);
    if (sourceOverride) c.src = sourceOverride;
    else {
      c.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      c.src = ctx.createMediaStreamSource(c.stream);
    }
  } catch {
    stopConversation("❌ Accès au micro refusé. Autorise-le dans les réglages du téléphone.");
    return;
  }
  if (convo !== c) return;

  connectConversation(c);

  const resample = makeResampler(ctx.sampleRate);
  let pending = [], pendingLen = 0;
  c.node = new AudioWorkletNode(ctx, "tap");
  c.node.port.onmessage = ({ data: frame }) => {
    if (!c.active) return;
    let pcm = resample(frame);
    // pendant que la traduction est lue (et juste après) : on envoie du silence
    if (ctx.currentTime < c.playEnd + ECHO_GUARD_S) pcm = new Int16Array(pcm.length);
    pending.push(pcm); pendingLen += pcm.length;
    if (pendingLen >= 1600) {
      const chunk = new Int16Array(pendingLen);
      let o = 0;
      for (const p of pending) { chunk.set(p, o); o += p.length; }
      pending = []; pendingLen = 0;
      if (c.ready && c.ws?.readyState === WebSocket.OPEN) {
        c.ws.send(JSON.stringify({ realtimeInput: { audio: { data: int16ToBase64(chunk), mimeType: "audio/pcm;rate=16000" } } }));
      }
    }
  };
  c.src.connect(c.node);
  c.mute = ctx.createGain();
  c.mute.gain.value = 0;
  c.node.connect(c.mute).connect(ctx.destination);
}

function connectConversation(c) {
  c.ready = false;
  c.lastOpen = performance.now();
  const ws = new WebSocket(`${WS_URL}?key=${encodeURIComponent(settings.apiKey)}`);
  c.ws = ws;
  ws.onopen = () => ws.send(JSON.stringify({
    setup: {
      model: LIVE_MODEL,
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: settings.voiceTh || "Kore" } } },
      },
      systemInstruction: { parts: [{ text: conversationPrompt() }] },
      realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: 500 } },
    },
  }));
  ws.onmessage = async (ev) => {
    const text = typeof ev.data === "string" ? ev.data : await ev.data.text();
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    onConversationMessage(c, msg);
  };
  ws.onclose = (ev) => {
    if (!c.active || c.ws !== ws) return;
    finishTurn(c);
    // la connexion a une durée limitée : on se reconnecte tout seul
    const quick = performance.now() - c.lastOpen < 5000;
    c.failures = quick ? c.failures + 1 : 0;
    if (c.failures >= 3) {
      const reason = ev.reason || "";
      return stopConversation("⚠️ " + (/api key/i.test(reason) ? "Clé API invalide. Vérifie-la dans les réglages."
        : reason ? `Connexion Google fermée : ${reason}` : "Connexion Google impossible. Vérifie internet."));
    }
    setTimeout(() => c.active && connectConversation(c), quick ? 1000 : 0);
  };
}

function currentTurn(c) {
  if (!c.turn) {
    c.turn = { dir: "fr-th", entry: { dir: "fr-th", src: "", dst: "", audio: null }, el: null, player: createPcmPlayer(getAudioCtx()) };
    currentPlayer = c.turn.player;
  }
  return c.turn;
}

function guessDir(t) {
  const { src, dst } = t.entry;
  if (src.trim()) return THAI_RE.test(src) ? "th-fr" : "fr-th";
  return THAI_RE.test(dst) ? "fr-th" : "th-fr";
}

function onConversationMessage(c, msg) {
  if (msg.setupComplete) {
    c.ready = true;
    setStatus("💬 Je vous écoute — parlez en français ou en thaï");
    return;
  }
  const sc = msg.serverContent;
  if (!sc) return;
  if (sc.inputTranscription?.text || sc.outputTranscription?.text) {
    const t = currentTurn(c);
    t.entry.src += sc.inputTranscription?.text || "";
    t.entry.dst += sc.outputTranscription?.text || "";
    t.dir = t.entry.dir = guessDir(t);
    renderEntry(t);
  }
  for (const part of sc.modelTurn?.parts || []) {
    const d = part.inlineData;
    if (!d?.data) continue;
    const samples = pcm16ToFloat32(base64ToArrayBuffer(d.data));
    if (isSilent(samples)) continue;
    const t = currentTurn(c);
    const rate = Number((d.mimeType || "").match(/rate=(\d+)/)?.[1]) || 24000;
    t.player.push(samples, rate);
    c.playEnd = Math.max(c.playEnd, t.player.endTime());
    setStatus("🔊 …");
  }
  if (sc.interrupted && c.turn) c.turn.player.stop();
  if (sc.turnComplete) {
    finishTurn(c);
    setStatus("💬 Je vous écoute — parlez en français ou en thaï");
  }
}

function finishTurn(c) {
  const t = c.turn;
  c.turn = null;
  if (!t) return;
  t.entry.audio = t.player.samples();
  if (t.entry.dst.trim()) {
    history.push(t.entry);
    if (t.el) t.el.querySelector(".replay").hidden = !t.entry.audio;
  } else t.el?.remove();
}

function stopConversation(message) {
  const c = convo;
  if (!c) return;
  c.active = false;
  convo = null;
  finishTurn(c);
  try { c.src?.disconnect(); c.node?.disconnect(); c.mute?.disconnect(); } catch {}
  c.stream?.getTracks().forEach((t) => t.stop());
  if (c.ws && c.ws.readyState <= WebSocket.OPEN) { try { c.ws.close(1000); } catch {} }
  btnConv.classList.remove("active");
  Object.values(btns).forEach((b) => (b.disabled = false));
  setStatus(message || "");
}

btnConv.addEventListener("click", () => {
  getAudioCtx();
  if (convo) return stopConversation();
  if (session) endSession(session);
  startConversation();
});

// ---------- Dialogue réglages ----------
function fillVoices(select, current) {
  select.innerHTML = VOICES.map(([n, d]) =>
    `<option value="${n}" ${n === current ? "selected" : ""}>${n ? `${n} (${d})` : d}</option>`).join("");
}
function openSettings() {
  $("api-key").value = settings.apiKey;
  $("particle").value = settings.particle;
  fillVoices($("voice-th"), settings.voiceTh);
  fillVoices($("voice-fr"), settings.voiceFr);
  dlg.showModal();
}
$("btn-settings").addEventListener("click", openSettings);
dlg.addEventListener("close", () => {
  if (dlg.returnValue !== "save") return;
  settings.apiKey = $("api-key").value.trim();
  settings.particle = $("particle").value;
  settings.voiceTh = $("voice-th").value;
  settings.voiceFr = $("voice-fr").value;
  saveSettings();
  setStatus("✅ Réglages enregistrés");
  setTimeout(() => setStatus(""), 1500);
});
$("btn-clear").addEventListener("click", () => {
  history.length = 0;
  conv.innerHTML = "";
  dlg.close();
});

if (!settings.apiKey) setStatus("🔑 Ouvre les réglages ⚙︎ pour ajouter ta clé API Google.");

// Test sans micro : ouvrir avec ?debug pour exposer la session
if (new URLSearchParams(location.search).has("debug")) {
  window.__frth = { startSession, startConversation, stopConversation, getAudioCtx, settings,
    get session() { return session; }, get convo() { return convo; } };
}

// ---------- PWA ----------
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
