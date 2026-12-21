// Manual timing test (started by hand only). Renders ONE level of the current source in ONE voice with a chosen
// method, measures the time, and keeps a few sample files. It publishes nothing and changes nothing.
//
//   node voicetest.mjs <method> <shard> <total> <dir>
//
// method:
//   now        - the daily way: q8 model, one model call per sentence
//   joined     - q8 model, sentences packed together (up to MAX_PART characters) in one model call
//   full       - full-size (fp32) model, one model call per sentence
//   fulljoined - full-size model, sentences packed together
// env: TEST_LEVEL (default C1), TEST_VOICE (default af_heart), SAMPLE_IDS (default "1,2,3"), BUDGET_MINUTES (default 30)
import fs from "fs";
import path from "path";

process.env.BAKE_NO_MAIN = "1";
const { readSource, textFor, splitSentences } = await import("./bake.mjs");

const MAX_PART = 240; // same limit the daily bake uses for one model call
const SENTENCE_GAP = 0.06, TITLE_GAP = 0.25;

function pack(sentences) {
  const out = [];
  let cur = "";
  for (const s of sentences) {
    if (!s) continue;
    const next = cur ? `${cur} ${s}` : s;
    if (next.length > MAX_PART && cur) { out.push(cur); cur = s; } else cur = next;
  }
  if (cur) out.push(cur);
  return out;
}

function splitLong(s) {
  if (s.length <= MAX_PART) return [s];
  const out = [];
  let cur = "";
  for (const w of s.split(/\s+/)) {
    const next = cur ? `${cur} ${w}` : w;
    if (next.length > MAX_PART && cur) { out.push(cur); cur = w; } else cur = next;
  }
  if (cur) out.push(cur);
  return out;
}

function wav(samples, rate) {
  const b = Buffer.alloc(44 + samples.length * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + samples.length * 2, 4); b.write("WAVE", 8);
  b.write("fmt ", 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write("data", 36); b.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
  return b;
}

const [method, a1, a2, outDir] = process.argv.slice(2);
const shard = parseInt(a1, 10), total = parseInt(a2, 10);
const level = process.env.TEST_LEVEL || "C1", voice = process.env.TEST_VOICE || "af_heart";
const samples = new Set((process.env.SAMPLE_IDS || "1,2,3").split(",").map((x) => parseInt(x, 10)));
const joined = method === "joined" || method === "fulljoined";
const dtype = method === "full" || method === "fulljoined" ? "fp32" : "q8";

const src = await readSource(process.env.SOURCE_URL);
const items = src.items.map((it) => {
  const t = textFor(src, it, level);
  const body = splitSentences(t.body).map((p) => p.trim()).filter(Boolean);
  return { id: it.id, title: `Story ${it.id}. ${t.title}.`, body, chars: t.title.length + t.body.length };
});
// same greedy balance as the daily bake: longest first, to the lightest shard
const load = new Array(total).fill(0), mine = Array.from({ length: total }, () => []);
for (const it of [...items].sort((a, b) => b.chars - a.chars || a.id - b.id)) {
  let best = 0;
  for (let s = 1; s < total; s++) if (load[s] < load[best]) best = s;
  load[best] += it.chars;
  mine[best].push(it);
}

fs.mkdirSync(outDir, { recursive: true });
const t0 = Date.now();
const { KokoroTTS } = await import("kokoro-js");
const tts = await KokoroTTS.from_pretrained("onnx-community/Kokoro-82M-v1.0-ONNX", { dtype, device: "cpu" });
const loadSec = (Date.now() - t0) / 1000;
const deadline = Date.now() + parseFloat(process.env.BUDGET_MINUTES || "30") * 60000;

const clips = [];
for (const it of mine[shard] || []) {
  if (Date.now() > deadline) break;
  const s0 = Date.now();
  const calls = [[it.title, TITLE_GAP], ...(joined ? pack(it.body) : it.body).map((p) => [p, SENTENCE_GAP])];
  const pieces = [];
  let rate = 24000, n = 0;
  for (const [text, gap] of calls) {
    if (!/[A-Za-z0-9]/.test(text)) continue;
    for (const sub of splitLong(text)) {
      const a = await tts.generate(sub, { voice });
      rate = a.sampling_rate;
      pieces.push(a.audio);
      n++;
    }
    pieces.push(new Float32Array(Math.round(gap * rate)));
  }
  const all = new Float32Array(pieces.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of pieces) { all.set(p, o); o += p.length; }
  const sec = (Date.now() - s0) / 1000;
  clips.push({ id: it.id, chars: it.chars, calls: n, renderSec: Number(sec.toFixed(2)), audioSec: Number((all.length / rate).toFixed(2)) });
  if (samples.has(it.id)) fs.writeFileSync(path.join(outDir, `${method}-${level}-${it.id}.wav`), wav(all, rate));
  console.log(`${method} story ${it.id}: ${sec.toFixed(1)}s for ${(all.length / rate).toFixed(1)}s of speech, ${n} calls`);
}
const result = { method, dtype, level, voice, shard, total, loadSec, planned: (mine[shard] || []).length, clips };
fs.writeFileSync(path.join(outDir, `time-${method}-${shard}.json`), JSON.stringify(result));
console.log(`${method} shard ${shard}: ${clips.length}/${result.planned} clips, model load ${loadSec.toFixed(1)}s, render ${clips.reduce((a, c) => a + c.renderSec, 0).toFixed(1)}s`);
