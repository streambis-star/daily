// Batch text-to-speech job.
//
//   node bake.mjs info                      -> prints {"stamp":..,"edition":..} of the current source page
//   node bake.mjs run <shard> <total> <dir> -> renders this shard's clips into <dir>
//
// The source page address comes from the SOURCE_URL environment variable (a repository secret).
// Every clip is spoken one sentence at a time, so long texts are read to the end, and a small
// .json file next to each .mp3 records when each sentence starts.
import fs from "fs";
import path from "path";
import vm from "vm";
import crypto from "crypto";
import { createRequire } from "module";

const require = createRequire(import.meta.url);

export const VOICES = ["af_heart", "bf_emma", "am_puck", "bm_george"];
export const LEVELS = ["A2", "B1", "A1", "B2", "C1"]; // A2 is the default level: it is rendered first
const SENTENCE_GAP = 0.06; // seconds of silence between sentences
const TITLE_GAP = 0.25; // seconds of silence after the title
const MAX_PART = 240; // characters per model call (the model stops reading after ~27 s of speech)

// ---------- text helpers (must match the page's own sentence split) ----------
export const textHash = (parts) => crypto.createHash("sha256").update(parts.join("\n")).digest("hex");

export function splitSentences(text) {
  const src = String(text || "");
  const parts = src.match(/[^.!?]+(?:[.!?]+["”’)\]]*)?\s*|[.!?]+\s*/g);
  return parts && parts.length && parts.join("") === src ? parts : [src];
}

function splitLong(sentence) {
  const s = sentence.trim();
  if (s.length <= MAX_PART) return [s];
  const out = [];
  // prefer commas / semicolons, then plain word boundaries
  let cur = "";
  for (const w of s.split(/\s+/)) {
    const next = cur ? `${cur} ${w}` : w;
    if (next.length > MAX_PART && cur) {
      out.push(cur);
      cur = w;
    } else {
      cur = next;
      if (/[,;:]$/.test(w) && cur.length > MAX_PART * 0.6) {
        out.push(cur);
        cur = "";
      }
    }
  }
  if (cur) out.push(cur);
  return out;
}

// ---------- source ----------
export async function readSource(url) {
  if (!url) throw new Error("SOURCE_URL is not set");
  let html = "";
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const r = await fetch(url, { headers: { "Cache-Control": "no-cache" } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      html = await r.text();
      break;
    } catch (e) {
      if (attempt === 4) throw new Error(`source not reachable (${e.message})`);
      await new Promise((res) => setTimeout(res, 5000 * attempt));
    }
  }
  return parseSource(html);
}

export function parseSource(html) {
  const ed = /const\s+EDITION_ID\s*=\s*"([^"]+)"/.exec(html);
  const st = /const\s+BUILD_STAMP\s*=\s*"([^"]+)"/.exec(html);
  const block = html.match(/const\s+NEWS_DATA\s*=\s*(\[[\s\S]*?\]);\s*const\s+LEVEL_VARIANTS\s*=\s*(\{[\s\S]*?\});\s*const\s+QUIZ_POOL/);
  if (!ed || !st || !block) throw new Error("source page format not recognised");
  return { edition: ed[1], stamp: st[1], items: JSON.parse(block[1]), variants: JSON.parse(block[2]) };
}

export function textFor(src, item, level) {
  if (level === "A2") return { title: item.titleEn, body: item.bodyEn };
  const v = src.variants[String(item.id)] && src.variants[String(item.id)][level];
  return v && v.title && v.body ? { title: v.title, body: v.body } : { title: item.titleEn, body: item.bodyEn };
}

// One task = one clip. parts[0] is the spoken title line, parts[1..] the body sentences.
export function buildTasks(src) {
  const tasks = [];
  for (const level of LEVELS) {
    for (const item of src.items) {
      const t = textFor(src, item, level);
      const parts = [`Story ${item.id}. ${t.title}.`, ...splitSentences(t.body).map((p) => p.trim())];
      const chars = parts.reduce((a, p) => a + p.length, 0);
      for (const voice of VOICES) tasks.push({ voice, level, id: item.id, parts, chars });
    }
  }
  return tasks;
}

// Deterministic balance: every shard computes the same split from the same page.
export function assignShards(tasks, total) {
  const load = new Array(total).fill(0);
  const mine = Array.from({ length: total }, () => []);
  const order = tasks.map((t, i) => i).sort((a, b) => {
    const la = LEVELS.indexOf(tasks[a].level), lb = LEVELS.indexOf(tasks[b].level);
    if (la !== lb) return la - lb; // A2 everywhere first
    return tasks[b].chars - tasks[a].chars || a - b;
  });
  for (const i of order) {
    let best = 0;
    for (let s = 1; s < total; s++) if (load[s] < load[best]) best = s;
    load[best] += tasks[i].chars;
    mine[best].push(tasks[i]);
  }
  return mine;
}

// ---------- audio ----------
function makeEncoder() {
  const code = fs.readFileSync(require.resolve("lamejs/lame.all.js"), "utf8");
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return (samples, rate) => {
    const enc = new ctx.lamejs.Mp3Encoder(1, rate, 48);
    const i16 = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      i16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    const out = [];
    for (let i = 0; i < i16.length; i += 1152) {
      const b = enc.encodeBuffer(i16.subarray(i, i + 1152));
      if (b.length) out.push(Buffer.from(b));
    }
    const tail = enc.flush();
    if (tail.length) out.push(Buffer.from(tail));
    return Buffer.concat(out);
  };
}

export async function renderClip(tts, task) {
  const pieces = [];
  const starts = [];
  let rate = 24000;
  let t = 0;
  for (let i = 0; i < task.parts.length; i++) {
    starts.push(Number(t.toFixed(3)));
    const text = task.parts[i];
    if (!/[A-Za-z0-9]/.test(text)) continue;
    for (const sub of splitLong(text)) {
      const a = await tts.generate(sub, { voice: task.voice });
      rate = a.sampling_rate;
      pieces.push(a.audio);
      t += a.audio.length / rate;
    }
    const gap = i === 0 ? TITLE_GAP : SENTENCE_GAP;
    pieces.push(new Float32Array(Math.round(gap * rate)));
    t += gap;
  }
  const total = pieces.reduce((a, p) => a + p.length, 0);
  const all = new Float32Array(total);
  let o = 0;
  for (const p of pieces) {
    all.set(p, o);
    o += p.length;
  }
  return { samples: all, rate, starts, duration: Number((total / rate).toFixed(3)) };
}

async function main() {
  const [cmd, a1, a2, a3] = process.argv.slice(2);
  const src = await readSource(process.env.SOURCE_URL);
  if (cmd === "info") {
    console.log(JSON.stringify({ stamp: src.stamp, edition: src.edition, items: src.items.length }));
    return;
  }
  if (cmd !== "run") throw new Error("usage: node bake.mjs info | run <shard> <total> <dir>");
  const shard = parseInt(a1, 10), total = parseInt(a2, 10), outDir = a3;
  const wantStamp = process.env.EXPECT_STAMP || "";
  if (wantStamp && wantStamp !== src.stamp) throw new Error("source changed since the check step; stopping");
  const mine = assignShards(buildTasks(src), total)[shard] || [];
  const deadline = Date.now() + parseFloat(process.env.BUDGET_MINUTES || "55") * 60000;

  const { KokoroTTS } = await import("kokoro-js");
  // full-size model (fp32): on these machines it rendered the same C1 set in 989 s against 2038 s for q8 (12/21 test)
  const tts = await KokoroTTS.from_pretrained("onnx-community/Kokoro-82M-v1.0-ONNX", { dtype: "fp32", device: "cpu" });
  const encode = makeEncoder();
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, `stamp-${shard}.txt`), src.stamp);

  const started = Date.now();
  let done = 0;
  for (const task of mine) {
    if (Date.now() > deadline) {
      console.log(`time budget reached: ${done}/${mine.length} clips`);
      break;
    }
    const clip = await renderClip(tts, task);
    const dir = path.join(outDir, task.voice, task.level);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${task.id}.mp3`), encode(clip.samples, clip.rate));
    // hash = fingerprint of the exact words this clip speaks (one line per part), so the page that uses the clip
    // can check, before it goes live, that its words are the same
    fs.writeFileSync(
      path.join(dir, `${task.id}.json`),
      JSON.stringify({ stamp: src.stamp, starts: clip.starts, duration: clip.duration, hash: textHash(task.parts) })
    );
    done++;
    if (done % 10 === 0) console.log(`${done}/${mine.length} clips · ${Math.round((Date.now() - started) / 1000)}s`);
  }
  console.log(`shard ${shard + 1}/${total}: ${done}/${mine.length} clips in ${Math.round((Date.now() - started) / 1000)}s`);
}

if (!process.env.BAKE_NO_MAIN) {
  main().catch((e) => {
    console.error(`error: ${e.message}`);
    process.exit(1);
  });
}
