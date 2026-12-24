// Batch text-to-speech job.
//
//   node bake.mjs info                      -> prints {"stamp":..,"edition":..} of the current source page
//   node bake.mjs run <shard> <total> <dir> -> renders this shard's clips into <dir>
//
// The source page address comes from the SOURCE_URL environment variable (a repository secret).
// Every clip is spoken one sentence at a time, so long texts are read to the end, and a small
// .json file next to each .mp3 records when each sentence starts, and when its sound ends ("ends").
//
// Next to the page there can be talk/<level>.json: {"stamp", "items": {"<id>": ["line", ...]}} = the same item told in
// a talking style. When it is there (and made for this very page) the clip speaks those lines instead of the body, with
// a pace and a pause of their own for every line; the .json then says "talk": true. No such file = the body, as before.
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
const TARGET_LUFS = -15; // loudness of every clip (owner choice 2026-12-22: about twice as loud as before)
const MP3_LOSS = 0.4; // the 48 kbps mp3 measures about 0.4 LU quieter than the samples it was made from (12/22 test)
const PEAK_CEILING = 0.71; // highest allowed sample (about -3 dBFS): the 48 kbps mp3 overshoots by up to ~2.5 dB
const MAX_GAIN_DB = 24;

// ---------- text helpers (must match the page's own sentence split) ----------
export const textHash = (parts) => crypto.createHash("sha256").update(parts.join("\n")).digest("hex");

// One sentence per piece. The same function, letter for letter, in the page, in the voice check and in the voice program.
// A mark ends a sentence only when a space and the start of a new sentence follow: 6.5, U.S., N.Y., Cars.com, Mr. do not.
export function splitSentences(text) {
  const src = String(text || "");
  const parts = [];
  const marks = /[.!?]+["”'’)\]]*(?=\s|$)/g;
  let from = 0, m;
  while ((m = marks.exec(src))) {
    const space = /^\s*/.exec(src.slice(marks.lastIndex))[0];
    const end = marks.lastIndex + space.length;
    const next = (/^["“'‘(\[]*(\S+)/.exec(src.slice(end)) || ["", ""])[1];
    if (next && !endsSentence(src.slice(from, marks.lastIndex), next)) continue;
    parts.push(src.slice(from, end));
    from = end;
  }
  if (from < src.length) parts.push(src.slice(from));
  return parts.length && parts.join("") === src ? parts : [src];
}
function endsSentence(piece, next) {
  if (/^(?:[a-z](?![A-Z])|[,;:&–—-])/.test(next)) return false; // the sentence simply goes on
  const last = (/(\S+)$/.exec(piece) || ["", ""])[1].replace(/^["“'‘(\[]+/, "");
  if (/^(?:Mr|Mrs|Ms|Dr|Prof|St|Mt|Ft|Gen|Sen|Rep|Gov|Lt|Col|Capt|Cmdr|Sgt|Maj|Adm|Rev|Hon|Pres|vs|Messrs)\.$/.test(last)) return false; // a name follows
  if (/^(?:Nos?|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec|Fig|Vol|approx)\.$/.test(last)) return !/^[$£€]?\d/.test(next); // a number follows
  if (/^(?:a\.m|p\.m)\.$/i.test(last)) return !/^(?:(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day|E[SD]?T|P[SD]?T|C[SD]?T|M[SD]?T|GMT|UTC|BST|CET|KST|JST|I[SD]T)\b/.test(next);
  // U.S. N.Y. Ph.D. Inc. Jr. and initials (John F. Kennedy): over only when a usual first word of a sentence follows
  if (/^(?:[A-Z]\.|(?:[A-Za-z]{1,2}\.){2,}|(?:Inc|Corp|Ltd|Co|Bros|Jr|Sr)\.)$/.test(last)) return /^(?:The|This|That|These|Those|There|Then|They|Their|It|Its|In|If|Is|He|His|She|Her|We|Our|You|But|And|Or|So|A|An|As|At|After|All|Also|Although|Another|Because|Before|Both|By|During|Each|Even|Experts|Officials|For|From|However|Many|Meanwhile|More|Most|Now|On|Once|One|Only|Other|Over|People|Police|Researchers|Scientists|Several|Since|Some|Still|To|Today|Two|Under|Until|What|When|Where|Which|While|Who|Why|With|Without|Yet)\b/.test(next);
  return true;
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

// ---------- talking style ----------
export const TALK_TITLE_GAP = 0.45; // after the title, before the first talk line
// How one talk line is said: a little slower for short, weighty lines, a little quicker for long ones, and a pause that
// fits what comes next. No randomness: the same line always gets the same pace (the page's checker computes it again).
export function linePace(line, next) {
  const count = (s) => (String(s || "").match(/[A-Za-z0-9$][^\s]*/g) || []).length;
  const words = count(line);
  const speed = /\.\.\./.test(line) || words <= 3 ? 0.92 : words >= 11 ? 1.04 : 1;
  let gap = words <= 3 ? 0.36 : /\?["”’]?$/.test(line) ? 0.38 : /!["”’]?$/.test(line) ? 0.42 : /\.\.\./.test(line) ? 0.4 : 0.28;
  if (next && count(next) <= 4) gap = Math.max(gap, 0.44); // a short line after this one is a punch line
  return { speed, gap };
}
// Cuts the silence the model leaves at both ends, so that the pause between two lines is really the one above.
export function trimSilence(a, rate) {
  const w = Math.round(0.01 * rate);
  const loud = (i) => {
    let m = 0;
    for (let k = i; k < Math.min(a.length, i + w); k++) m = Math.max(m, Math.abs(a[k]));
    return m > 0.012;
  };
  let s = 0, e = a.length;
  while (s < e && !loud(s)) s += w;
  while (e > s && !loud(Math.max(0, e - w))) e -= w;
  return e > s ? a.slice(Math.max(0, s - 2 * w), Math.min(a.length, e + 5 * w)) : a;
}

// When the sound of every part is really over, in seconds of the finished mp3. The model leaves 0.4 to 1 s of silence at
// the end of a sentence, so the start of the next one says little about it. The encoder shifts the sound by MP3_DELAY.
export const MP3_DELAY = 0.046;
export function soundEnds(samples, rate, starts) {
  const w = Math.round(0.01 * rate);
  return starts.map((s, i) => {
    const from = Math.round(s * rate), to = i + 1 < starts.length ? Math.round(starts[i + 1] * rate) : samples.length;
    for (let e = to; e > from; e -= w) {
      for (let k = Math.max(from, e - w); k < e; k++) if (Math.abs(samples[k]) > 0.012) return Number((e / rate + MP3_DELAY).toFixed(3));
    }
    return s; // nothing said here
  });
}

// ---------- source ----------
// The talk files are optional: whatever goes wrong here, the clip simply speaks the body.
export async function readTalk(url, stamp) {
  const talk = {};
  for (const level of LEVELS) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const r = await fetch(new URL(`talk/${level}.json?v=${encodeURIComponent(stamp)}`, url), { headers: { "Cache-Control": "no-cache" } });
        if (r.status === 404) break;
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = await r.json();
        if (j && j.stamp === stamp && j.items && typeof j.items === "object") talk[level] = j.items;
        break;
      } catch (e) {
        if (attempt < 3) await new Promise((res) => setTimeout(res, 2000 * attempt));
      }
    }
  }
  return talk;
}
export function talkFor(src, id, level) {
  const lines = src.talk && src.talk[level] && src.talk[level][String(id)];
  return Array.isArray(lines) && lines.length > 1 && lines.every((x) => typeof x === "string" && /[A-Za-z0-9]/.test(x) && x.length <= MAX_PART) ? lines : null;
}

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
  const src = parseSource(html);
  src.talk = await readTalk(url, src.stamp);
  return src;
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
      const talk = talkFor(src, item.id, level);
      const parts = [`Story ${item.id}. ${t.title}.`, ...(talk || splitSentences(t.body).map((p) => p.trim()))];
      const chars = parts.reduce((a, p) => a + p.length, 0);
      for (const voice of VOICES) tasks.push({ voice, level, id: item.id, parts, chars, talk: Boolean(talk) });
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
// Integrated loudness (ITU-R BS.1770: K-weighting, 400 ms blocks, -70 LUFS and -10 LU gates).
function biquad(x, b0, b1, b2, a1, a2) {
  const y = new Float64Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}
export function loudness(samples, rate) {
  let K = Math.tan((Math.PI * 1681.974450955533) / rate);
  const Q1 = 0.7071752369554196, Vh = Math.pow(10, 3.999843853973347 / 20), Vb = Math.pow(Vh, 0.4996667741545416);
  let a0 = 1 + K / Q1 + K * K;
  let y = biquad(samples, (Vh + (Vb * K) / Q1 + K * K) / a0, (2 * (K * K - Vh)) / a0, (Vh - (Vb * K) / Q1 + K * K) / a0,
    (2 * (K * K - 1)) / a0, (1 - K / Q1 + K * K) / a0);
  K = Math.tan((Math.PI * 38.13547087602444) / rate);
  const Q2 = 0.5003270373238773;
  a0 = 1 + K / Q2 + K * K;
  y = biquad(y, 1, -2, 1, (2 * (K * K - 1)) / a0, (1 - K / Q2 + K * K) / a0);
  const block = Math.round(0.4 * rate), step = Math.round(0.1 * rate), z = [];
  for (let s = 0; s + block <= y.length; s += step) {
    let e = 0;
    for (let i = s; i < s + block; i++) e += y[i] * y[i];
    z.push(e / block);
  }
  const lk = (v) => -0.691 + 10 * Math.log10(v);
  const mean = (a) => a.reduce((p, q) => p + q, 0) / a.length;
  const abs = z.filter((v) => v > 0 && lk(v) > -70);
  if (!abs.length) return -Infinity;
  const rel = lk(mean(abs)) - 10;
  const gated = abs.filter((v) => lk(v) > rel);
  return lk(mean(gated.length ? gated : abs));
}
// Gain then a look-ahead peak limiter (3 ms attack, 80 ms release) so no sample passes PEAK_CEILING.
function gainAndLimit(samples, rate, gainDb) {
  const g = Math.pow(10, gainDb / 20), n = samples.length;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = samples[i] * g;
  const look = Math.max(1, Math.round(0.003 * rate));
  const need = new Float32Array(n);
  for (let i = 0; i < n; i++) { const a = Math.abs(x[i]); need[i] = a > PEAK_CEILING ? PEAK_CEILING / a : 1; }
  const env = new Float32Array(n), dq = new Int32Array(n);
  let h = 0, t = 0;
  for (let i = n - 1; i >= 0; i--) { // env[i] = min(need[i .. i+look])
    while (t > h && need[dq[t - 1]] >= need[i]) t--;
    dq[t++] = i;
    while (dq[h] > i + look) h++;
    env[i] = need[dq[h]];
  }
  const rel = 1 - Math.exp(-1 / (0.08 * rate)), att = 1 - Math.exp(-1 / (0.003 * rate));
  for (let i = 1; i < n; i++) env[i] = Math.min(env[i], env[i - 1] + (1 - env[i - 1]) * rel);
  for (let i = n - 2; i >= 0; i--) env[i] = Math.min(env[i], env[i + 1] + (1 - env[i + 1]) * att);
  for (let i = 0; i < n; i++) x[i] *= env[i];
  return x;
}
// Bring a clip to TARGET_LUFS; the limiter takes some loudness away, so correct the gain up to 6 times.
export function normalize(samples, rate) {
  const start = loudness(samples, rate);
  if (!isFinite(start)) return samples;
  const want = TARGET_LUFS + MP3_LOSS;
  let gain = Math.min(MAX_GAIN_DB, want - start), out = samples;
  for (let k = 0; k < 6; k++) {
    out = gainAndLimit(samples, rate, gain);
    const miss = want - loudness(out, rate);
    if (Math.abs(miss) <= 0.2 || gain >= MAX_GAIN_DB) break;
    gain = Math.min(MAX_GAIN_DB, gain + 1.5 * miss);
  }
  return out;
}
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
    const pace = task.talk && i > 0 ? linePace(text, task.parts[i + 1]) : null;
    for (const sub of splitLong(text)) {
      const a = await tts.generate(sub, { voice: task.voice, speed: pace ? pace.speed : 1 });
      rate = a.sampling_rate;
      const said = pace ? trimSilence(a.audio, rate) : a.audio;
      pieces.push(said);
      t += said.length / rate;
    }
    const gap = pace ? pace.gap : i === 0 ? (task.talk ? TALK_TITLE_GAP : TITLE_GAP) : SENTENCE_GAP;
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
  // AS_STAMP: say the same page once more, reading the article itself, as a new set with a stamp of its own (so no player
  // mixes it with the old set it has kept). Only for the edition that is out now.
  const asStamp = process.env.AS_STAMP || "";
  if (asStamp) {
    if (!/^\d{4}-\d{2}-\d{2}-\d{10}$/.test(asStamp) || !asStamp.startsWith(src.edition + "-") || asStamp === src.stamp) throw new Error("AS_STAMP does not fit this edition");
    src.stamp = asStamp;
    src.talk = {};
  }
  if (cmd === "info") {
    const talk = Object.values(src.talk).reduce((n, x) => n + Object.keys(x).length, 0);
    console.log(JSON.stringify({ stamp: src.stamp, edition: src.edition, items: src.items.length, talk }));
    return;
  }
  if (cmd !== "run") throw new Error("usage: node bake.mjs info | run <shard> <total> <dir>");
  const shard = parseInt(a1, 10), total = parseInt(a2, 10), outDir = a3;
  const wantStamp = process.env.EXPECT_STAMP || "";
  if (wantStamp && wantStamp !== src.stamp) throw new Error("source changed since the check step; stopping");
  const mine = assignShards(buildTasks(src), total)[shard] || [];
  console.log(`${mine.length} clips, ${mine.filter((x) => x.talk).length} of them in the talking style`);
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
    const sound = normalize(clip.samples, clip.rate);
    fs.writeFileSync(path.join(dir, `${task.id}.mp3`), encode(sound, clip.rate));
    // hash = fingerprint of the exact words this clip speaks (one line per part), so the page that uses the clip
    // can check, before it goes live, that its words are the same
    fs.writeFileSync(
      path.join(dir, `${task.id}.json`),
      JSON.stringify({ stamp: src.stamp, starts: clip.starts, ends: soundEnds(sound, clip.rate, clip.starts), duration: clip.duration, hash: textHash(task.parts), ...(task.talk ? { talk: true } : {}) })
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
