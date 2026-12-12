'use strict';
/**
 * VibeMval server. Zero npm dependencies: needs Node 18+ and FFmpeg on PATH.
 * Optional: yt-dlp (YouTube import), OPENAI_API_KEY (transcription, AI clip picking, images),
 * REPLICATE_API_TOKEN (text/image to video).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');

/* ---------- config ---------- */
const ROOT = __dirname;
(function loadEnv() {
  try {
    for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch (e) { /* no .env is fine */ }
})();
const env = process.env;
const PORT = +env.PORT || 3000;
const HOST = env.HOST || '127.0.0.1';
const DATA = path.resolve(env.DATA_DIR || path.join(ROOT, 'data'));
const FILES = path.join(DATA, 'files');
const TMP = path.join(DATA, 'tmp');
const MAX_UPLOAD = (+env.MAX_UPLOAD_MB || 4096) * 1024 * 1024;
fs.mkdirSync(FILES, { recursive: true });
fs.mkdirSync(TMP, { recursive: true });

const OPENAI_KEY = () => env.OPENAI_API_KEY || '';
const REPLICATE_KEY = () => env.REPLICATE_API_TOKEN || '';
const IMAGE_MODEL = () => env.OPENAI_IMAGE_MODEL || 'gpt-image-1';
const CHAT_MODEL = () => env.OPENAI_CHAT_MODEL || 'gpt-4o-mini';
const VIDEO_MODEL = () => env.REPLICATE_VIDEO_MODEL || 'minimax/video-01';
const VIDEO_INPUT = () => env.REPLICATE_VIDEO_INPUT || '{"prompt":"{prompt}","first_frame_image":"{image}"}';

const FONT = (() => {
  const c = [env.FONT_FILE, 'C:/Windows/Fonts/arial.ttf', '/System/Library/Fonts/Supplemental/Arial.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf', '/usr/share/fonts/TTF/DejaVuSans.ttf'];
  return c.find(f => f && fs.existsSync(f)) || '';
})();

const MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json'
};
const UPLOAD_EXT = new Set(Object.keys(MIME).filter(e => !['.html', '.js', '.css', '.svg', '.json'].includes(e)));
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

/* ---------- small helpers ---------- */
const rid = (n = 8) => crypto.randomBytes(n).toString('hex');
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const num = (v, d) => (Number.isFinite(+v) && v !== '' && v !== null ? +v : d);
const even = n => Math.max(2, Math.round(n / 2) * 2);
const fail = (status, message) => Object.assign(new Error(message), { status });
const slug = s => String(s || 'clip').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'clip';
const fileOf = item => path.join(FILES, item.file);

function send(res, code, body, type = 'application/json') {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(data), 'Cache-Control': 'no-store' });
  res.end(data);
}
async function readJson(req, limit = 2e6) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > limit) throw fail(413, 'Request too large'); chunks.push(c); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { throw fail(400, 'Invalid JSON body'); }
}
function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: opts.cwd, windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; if (opts.onStdout) opts.onStdout(d.toString()); });
    p.stderr.on('data', d => { err += d; if (err.length > 2e6) err = err.slice(-1e6); if (opts.onStderr) opts.onStderr(d.toString()); });
    p.on('error', e => reject(e.code === 'ENOENT' ? fail(500, `${cmd} is not installed or not on PATH`) : e));
    p.on('close', code => code === 0 || opts.allowFail ? resolve({ stdout: out, stderr: err, code }) : reject(fail(500, `${cmd} failed: ${err.trim().split('\n').slice(-4).join(' | ')}`)));
  });
}
const have = async (cmd, args = ['--version']) => { try { await run(cmd, args); return true; } catch (e) { return false; } };

/* ---------- library ---------- */
const LIB_FILE = path.join(DATA, 'library.json');
let library = [];
try { library = JSON.parse(fs.readFileSync(LIB_FILE, 'utf8')); } catch (e) { /* new */ }
const saveLib = () => fs.writeFileSync(LIB_FILE, JSON.stringify(library));
const publicItem = i => { const { transcript, ...rest } = i; return { ...rest, hasTranscript: !!transcript }; };
const findItem = id => library.find(i => i.id === id) || (() => { throw fail(404, 'Media not found in your library'); })();

async function probe(abs) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', abs]);
  const j = JSON.parse(stdout);
  const v = (j.streams || []).find(s => s.codec_type === 'video');
  const a = (j.streams || []).find(s => s.codec_type === 'audio');
  const [n, d] = String((v && v.avg_frame_rate) || '0/1').split('/').map(Number);
  return {
    duration: +(j.format && j.format.duration) || 0, hasVideo: !!v, hasAudio: !!a,
    width: v ? v.width : 0, height: v ? v.height : 0, fps: d ? +(n / d).toFixed(2) : 0
  };
}
async function register(abs, { name, source, kind }) {
  const info = await probe(abs);
  const k = kind || (info.hasVideo ? 'video' : info.hasAudio ? 'audio' : null);
  if (!k) { fs.rmSync(abs, { force: true }); throw fail(400, 'That file has no readable video, audio or image stream.'); }
  const item = { id: rid(6), kind: k, name, file: path.basename(abs), source: source || 'upload', created: Date.now(), ...info };
  if (k === 'image') item.duration = 0;
  library.unshift(item); saveLib();
  return item;
}

/* ---------- jobs ---------- */
const jobs = new Map();
function newJob(type) {
  const j = { id: rid(6), type, status: 'queued', progress: 0, message: 'Queued', created: Date.now() };
  jobs.set(j.id, j);
  for (const [k, v] of jobs) if (Date.now() - v.created > 3600e3) jobs.delete(k);
  return j;
}
function startJob(type, fn) {
  const job = newJob(type);
  const upd = (patch) => Object.assign(job, patch);
  (async () => {
    try { upd({ status: 'running', message: 'Starting' }); const result = await fn(upd, job); upd({ status: 'completed', progress: 1, message: 'Done', result }); }
    catch (e) { console.error(`[job ${job.id}]`, e.message); upd({ status: 'failed', error: e.message, message: 'Failed' }); }
  })();
  return job;
}
function ffmpeg(args, { total, upd, base = 0, span = 1, cwd }) {
  const full = ['-y', '-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', ...args];
  return run('ffmpeg', full, {
    cwd, onStdout: s => {
      const m = s.match(/out_time_(?:us|ms)=(\d+)/g);
      if (m && total && upd) { const us = +m[m.length - 1].split('=')[1]; upd({ progress: clamp(base + span * (us / 1e6 / total), 0, 0.99) }); }
    }
  });
}

/* ---------- YouTube import (user-supplied yt-dlp) ---------- */
const YT_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);
function importYouTube(body) {
  if (!body.confirmRights) throw fail(400, 'Confirm that you own this video or have permission to process it.');
  let u; try { u = new URL(String(body.url)); } catch (e) { throw fail(400, 'That is not a valid URL.'); }
  if (!['http:', 'https:'].includes(u.protocol) || !YT_HOSTS.has(u.hostname)) throw fail(400, 'Only YouTube links are supported here.');
  return startJob('youtube', async (upd) => {
    if (!(await have('yt-dlp'))) throw fail(501, 'yt-dlp is not installed. Install it (see README), or upload the video file instead.');
    upd({ message: 'Reading video details' });
    const t = await run('yt-dlp', ['--no-playlist', '--no-warnings', '--print', 'title', u.href], { allowFail: true });
    const title = (t.stdout || '').trim().split('\n')[0] || 'YouTube video';
    const id = rid(6);
    upd({ message: 'Downloading' });
    await run('yt-dlp', ['--no-playlist', '--no-warnings', '--newline', '-f', 'bv*[height<=1080]+ba/b[height<=1080]/b', '--merge-output-format', 'mp4',
      '-o', path.join(FILES, id + '.%(ext)s'), u.href], {
      onStdout: s => { const m = s.match(/(\d+(?:\.\d+)?)%/g); if (m) upd({ progress: clamp(parseFloat(m[m.length - 1]) / 100 * 0.95, 0, 0.95), message: 'Downloading ' + m[m.length - 1] }); }
    });
    const f = fs.readdirSync(FILES).find(x => x.startsWith(id + '.') && !x.endsWith('.part'));
    if (!f) throw fail(500, 'Download finished but no file was produced.');
    const item = await register(path.join(FILES, f), { name: title, source: 'youtube' });
    return { item: publicItem(item) };
  });
}

/* ---------- AI clipper ---------- */
async function silenceMap(abs) {
  const { stderr } = await run('ffmpeg', ['-hide_banner', '-nostats', '-i', abs, '-vn', '-af', 'silencedetect=noise=-32dB:d=0.5', '-f', 'null', '-'], { allowFail: true });
  const out = []; let s = null;
  for (const line of stderr.split('\n')) {
    let m = line.match(/silence_start:\s*(-?[\d.]+)/); if (m) s = Math.max(0, +m[1]);
    m = line.match(/silence_end:\s*([\d.]+)/); if (m && s !== null) { out.push({ s, e: +m[1] }); s = null; }
  }
  return out;
}
function heuristicClips(duration, sil, count, min, max) {
  const cuts = [0, ...sil.map(x => (x.s + x.e) / 2), duration].sort((a, b) => a - b);
  const silIn = (a, b) => sil.reduce((t, x) => t + Math.max(0, Math.min(b, x.e) - Math.max(a, x.s)), 0);
  const target = (min + max) / 2, cands = [];
  for (let i = 0; i < cuts.length; i++) {
    let best = null;
    for (let j = i + 1; j < cuts.length; j++) {
      const d = cuts[j] - cuts[i]; if (d > max) break;
      if (d >= min && (!best || Math.abs(d - target) < Math.abs(best.d - target))) best = { j, d };
    }
    if (best) cands.push({ start: cuts[i], end: cuts[best.j], score: Math.round(100 * (1 - silIn(cuts[i], cuts[best.j]) / best.d)) });
  }
  cands.sort((a, b) => b.score - a.score);
  const picked = [];
  for (const c of cands) { if (picked.length >= count) break; if (!picked.some(p => c.start < p.end && c.end > p.start)) picked.push(c); }
  if (!picked.length) for (let t = 0, n = 0; t + min <= duration && n < count; t += max, n++) picked.push({ start: t, end: Math.min(duration, t + max), score: 50 });
  return picked.sort((a, b) => a.start - b.start).map((c, i) => ({
    start: +c.start.toFixed(2), end: +c.end.toFixed(2), score: c.score, title: `Clip ${i + 1}`,
    reason: 'Continuous speech between natural pauses. Add OPENAI_API_KEY for transcript-based, AI-picked moments.'
  }));
}
async function openai(pathname, init) {
  const r = await fetch('https://api.openai.com' + pathname, { ...init, headers: { Authorization: 'Bearer ' + OPENAI_KEY(), ...(init.headers || {}) } });
  const text = await r.text(); let j; try { j = JSON.parse(text); } catch (e) { j = { raw: text }; }
  if (!r.ok) throw fail(502, 'OpenAI: ' + ((j.error && j.error.message) || text.slice(0, 200)));
  return j;
}
async function transcribe(abs, duration, upd) {
  const CH = 1200, segs = [];
  for (let off = 0, n = 0; off < duration; off += CH, n++) {
    upd({ message: `Transcribing ${Math.min(100, Math.round(off / duration * 100))}%`, progress: 0.05 + 0.55 * (off / duration) });
    const tmp = path.join(TMP, `tr_${rid(4)}.mp3`);
    await run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(off), '-t', String(CH), '-i', abs, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', tmp]);
    const fd = new FormData();
    fd.append('file', new Blob([fs.readFileSync(tmp)]), 'audio.mp3'); fd.append('model', 'whisper-1'); fd.append('response_format', 'verbose_json');
    fs.rmSync(tmp, { force: true });
    const j = await openai('/v1/audio/transcriptions', { method: 'POST', body: fd });
    for (const s of j.segments || []) segs.push({ start: +(s.start + off).toFixed(2), end: +(s.end + off).toFixed(2), text: String(s.text).trim() });
  }
  return segs;
}
async function aiPickClips(segs, duration, count, min, max, topic) {
  const lines = []; let cur = null;
  for (const s of segs) { if (!cur || s.end - cur.start > 14) { cur = { start: s.start, end: s.end, text: s.text }; lines.push(cur); } else { cur.end = s.end; cur.text += ' ' + s.text; } }
  let body = lines.map(l => `[${l.start.toFixed(1)}-${l.end.toFixed(1)}] ${l.text}`).join('\n');
  if (body.length > 120000) body = body.slice(0, 120000);
  const j = await openai('/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: CHAT_MODEL(), response_format: { type: 'json_object' }, temperature: 0.3,
      messages: [
        { role: 'system', content: 'You find the best short-form clips in a timestamped transcript. Each clip must start at the beginning of a thought and end on a finished thought, with a hook early on. Clips must not overlap. Reply with JSON only.' },
        { role: 'user', content: `Pick up to ${count} clips, each ${min}-${max} seconds long (total video ${Math.round(duration)}s).${topic ? ' Focus: ' + topic + '.' : ''}\nReturn {"clips":[{"start":number,"end":number,"title":string,"reason":string,"score":0-100}]} using the second timestamps below.\n\n${body}` }
      ]
    })
  });
  const parsed = JSON.parse(j.choices[0].message.content);
  const starts = segs.map(s => s.start), ends = segs.map(s => s.end);
  const snap = (v, arr) => arr.reduce((b, x) => Math.abs(x - v) < Math.abs(b - v) ? x : b, v);
  return (parsed.clips || []).map((c, i) => {
    let s = num(c.start, 0), e = num(c.end, 0);
    if (Math.abs(snap(s, starts) - s) < 3) s = snap(s, starts);
    if (Math.abs(snap(e, ends) - e) < 3) e = snap(e, ends);
    s = clamp(s, 0, duration); e = clamp(e, 0, duration);
    return { start: +s.toFixed(2), end: +e.toFixed(2), score: clamp(num(c.score, 80), 0, 100), title: String(c.title || `Clip ${i + 1}`).slice(0, 90), reason: String(c.reason || '').slice(0, 300) };
  }).filter(c => c.end - c.start >= Math.max(5, min - 8)).slice(0, count);
}
function analyzeClips(body) {
  const item = findItem(body.mediaId);
  if (item.kind !== 'video' && item.kind !== 'audio') throw fail(400, 'Choose a video to analyze.');
  const count = clamp(Math.round(num(body.count, 5)), 1, 20), min = clamp(num(body.minDur, 20), 5, 300), max = clamp(num(body.maxDur, 60), min + 1, 600);
  return startJob('analyze', async (upd) => {
    const abs = fileOf(item); let method = 'heuristic', clips;
    if (OPENAI_KEY()) {
      if (!item.transcript) { item.transcript = await transcribe(abs, item.duration, upd); saveLib(); }
      upd({ message: 'Choosing the best moments', progress: 0.7 });
      clips = await aiPickClips(item.transcript, item.duration, count, min, max, String(body.topic || '').slice(0, 200));
      method = 'ai';
    }
    if (!clips || !clips.length) {
      upd({ message: 'Detecting pauses and speech', progress: 0.3 });
      clips = heuristicClips(item.duration, await silenceMap(abs), count, min, max); method = 'heuristic';
    }
    return { method, clips: clips.map(c => ({ ...c, id: rid(3) })), hasTranscript: !!item.transcript };
  });
}
const OUT_SIZE = (ratio, short) => {
  const s = even(short);
  return { '9:16': [s, even(s * 16 / 9)], '16:9': [even(s * 16 / 9), s], '1:1': [s, s], '4:5': [s, even(s * 5 / 4)] }[ratio] || null;
};
const srtTime = t => { const ms = Math.round(t * 1000), z = (n, w = 2) => String(n).padStart(w, '0'); return `${z(Math.floor(ms / 3600000))}:${z(Math.floor(ms / 60000) % 60)}:${z(Math.floor(ms / 1000) % 60)},${z(ms % 1000, 3)}`; };
function wrap(text, w) { const out = []; let l = ''; for (const word of text.split(/\s+/)) { if ((l + ' ' + word).trim().length > w) { if (l) out.push(l); l = word; } else l = (l + ' ' + word).trim(); } if (l) out.push(l); return out.join('\n'); }
function makeSrt(segs, s, e, width) {
  let n = 1, out = '';
  for (const g of segs) {
    if (g.end <= s || g.start >= e) continue;
    out += `${n++}\n${srtTime(Math.max(0, g.start - s))} --> ${srtTime(Math.min(e, g.end) - s)}\n${wrap(g.text, width)}\n\n`;
  }
  return out;
}
function renderClips(body) {
  const item = findItem(body.mediaId);
  if (item.kind !== 'video') throw fail(400, 'Choose a video.');
  const clips = (Array.isArray(body.clips) ? body.clips : []).slice(0, 30);
  if (!clips.length) throw fail(400, 'Select at least one clip.');
  const ratio = ['9:16', '16:9', '1:1', '4:5', 'original'].includes(body.ratio) ? body.ratio : '9:16';
  const short = body.height === 1080 ? 1080 : 720, size = OUT_SIZE(ratio, short), blur = body.fit === 'blur';
  const captions = !!body.captions && !!item.transcript;
  return startJob('clips', async (upd) => {
    const results = [];
    for (let i = 0; i < clips.length; i++) {
      const c = clips[i], s = clamp(num(c.start, 0), 0, item.duration), e = clamp(num(c.end, 0), 0, item.duration), d = e - s;
      if (d < 1) throw fail(400, `Clip ${i + 1} is shorter than one second.`);
      upd({ message: `Rendering clip ${i + 1} of ${clips.length}` });
      const tag = rid(4), script = `fc_${tag}.txt`; let f;
      if (size) {
        const [W, H] = size;
        f = blur
          ? `[0:v]split[a][b];[a]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=24:6[bg];[b]scale=${W}:${H}:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[v0]`
          : `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1[v0]`;
      } else f = '[0:v]setsar=1[v0]';
      if (captions) {
        fs.writeFileSync(path.join(TMP, `c_${tag}.srt`), makeSrt(item.transcript, s, e, ratio === '16:9' || ratio === 'original' ? 46 : 26));
        f += `;[v0]subtitles=c_${tag}.srt:force_style='Alignment=2,FontSize=${ratio === '16:9' || ratio === 'original' ? 16 : 14},Bold=1,Outline=2,Shadow=0,MarginV=${ratio === '16:9' ? 20 : 70}'[v]`;
      } else f += ';[v0]null[v]';
      fs.writeFileSync(path.join(TMP, script), f);
      const outId = rid(6) + '.mp4';
      await ffmpeg(['-ss', String(s), '-t', String(d), '-i', fileOf(item), '-filter_complex_script', script, '-map', '[v]', '-map', '0:a?',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', path.join(FILES, outId)],
        { total: d, upd, base: i / clips.length, span: 1 / clips.length, cwd: TMP });
      fs.rmSync(path.join(TMP, script), { force: true }); fs.rmSync(path.join(TMP, `c_${tag}.srt`), { force: true });
      const it = await register(path.join(FILES, outId), { name: `${slug(c.title)}-${i + 1}.mp4`, source: 'clip' });
      results.push(publicItem(it));
    }
    return { items: results };
  });
}

/* ---------- image generation ---------- */
function generateImage(body) {
  const prompt = String(body.prompt || '').trim().slice(0, 4000);
  if (prompt.length < 3) throw fail(400, 'Describe the picture you want.');
  const size = ['1024x1024', '1536x1024', '1024x1536'].includes(body.size) ? body.size : '1024x1024';
  const n = clamp(Math.round(num(body.n, 1)), 1, 4);
  return startJob('image', async (upd) => {
    const items = [];
    const store = async (buf, i, provider) => {
      const f = rid(6) + '.png'; fs.writeFileSync(path.join(FILES, f), buf);
      const it = await register(path.join(FILES, f), { name: `${slug(prompt.slice(0, 30))}-${i + 1}.png`, source: provider, kind: 'image' });
      it.prompt = prompt; saveLib(); items.push(publicItem(it));
    };
    if (OPENAI_KEY()) {
      upd({ message: 'Generating with OpenAI', progress: 0.2 });
      const model = IMAGE_MODEL(), req = { model, prompt, size, n };
      if (model.startsWith('dall-e')) { req.response_format = 'b64_json'; if (model === 'dall-e-3') { req.n = 1; req.size = size === '1024x1024' ? size : size === '1536x1024' ? '1792x1024' : '1024x1792'; } }
      const j = await openai('/v1/images/generations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req) });
      let i = 0; for (const d of j.data || []) { await store(d.b64_json ? Buffer.from(d.b64_json, 'base64') : Buffer.from(await (await fetch(d.url)).arrayBuffer()), i++, 'openai'); }
    } else {
      const [w, h] = size.split('x');
      for (let i = 0; i < n; i++) {
        upd({ message: `Generating ${i + 1} of ${n} (keyless fallback service)`, progress: i / n });
        const r = await fetch(`https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=${w}&height=${h}&nologo=true&seed=${Math.floor(Math.random() * 1e6)}`);
        if (!r.ok) throw fail(502, 'The keyless image service is unavailable. Add OPENAI_API_KEY to .env for reliable image generation.');
        await store(Buffer.from(await r.arrayBuffer()), i, 'pollinations');
      }
    }
    if (!items.length) throw fail(502, 'No image came back from the provider.');
    return { items };
  });
}

/* ---------- video generation (Replicate) ---------- */
function generateVideo(body) {
  const prompt = String(body.prompt || '').trim().slice(0, 4000);
  if (prompt.length < 3) throw fail(400, 'Describe the video you want.');
  if (!REPLICATE_KEY()) throw fail(501, 'Video generation needs a provider key. Add REPLICATE_API_TOKEN to .env (see README), then restart.');
  const img = body.imageId ? findItem(body.imageId) : null;
  if (img && img.kind !== 'image') throw fail(400, 'The reference must be an image.');
  return startJob('video', async (upd) => {
    let template; try { template = JSON.parse(VIDEO_INPUT()); } catch (e) { throw fail(500, 'REPLICATE_VIDEO_INPUT in .env is not valid JSON.'); }
    const dataUri = img ? `data:${MIME[path.extname(img.file)] || 'image/png'};base64,${fs.readFileSync(fileOf(img)).toString('base64')}` : null;
    const input = {};
    for (const [k, v] of Object.entries(template)) {
      if (v === '{image}') { if (dataUri) input[k] = dataUri; }
      else if (v === '{prompt}') input[k] = prompt;
      else if (v === '{duration}') input[k] = num(body.duration, 5);
      else if (v === '{aspect}') input[k] = String(body.ratio || '16:9');
      else input[k] = v;
    }
    const model = VIDEO_MODEL();
    const H = { Authorization: 'Bearer ' + REPLICATE_KEY(), 'Content-Type': 'application/json' };
    upd({ message: 'Submitting to provider', progress: 0.03 });
    const r = await fetch(`https://api.replicate.com/v1/models/${model}/predictions`, { method: 'POST', headers: H, body: JSON.stringify({ input }) });
    let p = await r.json();
    if (!r.ok) throw fail(502, 'Replicate: ' + (p.detail || p.title || JSON.stringify(p).slice(0, 200)));
    const started = Date.now();
    while (!['succeeded', 'failed', 'canceled'].includes(p.status)) {
      if (Date.now() - started > 20 * 60e3) throw fail(504, 'The provider took longer than 20 minutes.');
      await new Promise(r => setTimeout(r, 3000));
      p = await (await fetch(p.urls.get, { headers: H })).json();
      upd({ message: `Provider is ${p.status} (${Math.round((Date.now() - started) / 1000)}s)`, progress: clamp(0.05 + (Date.now() - started) / 240000, 0.05, 0.9) });
    }
    if (p.status !== 'succeeded') throw fail(502, 'Generation ' + p.status + ': ' + (p.error || 'no details from provider'));
    const url = Array.isArray(p.output) ? p.output[0] : p.output;
    if (typeof url !== 'string') throw fail(502, 'Provider returned no video URL.');
    upd({ message: 'Downloading result', progress: 0.93 });
    const dl = await fetch(url); if (!dl.ok) throw fail(502, 'Could not download the generated video.');
    const f = rid(6) + '.mp4'; fs.writeFileSync(path.join(FILES, f), Buffer.from(await dl.arrayBuffer()));
    const it = await register(path.join(FILES, f), { name: `${slug(prompt.slice(0, 30))}.mp4`, source: 'generated' });
    it.prompt = prompt; saveLib();
    return { items: [publicItem(it)] };
  });
}

/* ---------- editor render ---------- */
function atempoChain(sp) { const p = []; let s = sp; while (s < 0.5) { p.push('atempo=0.5'); s /= 0.5; } if (Math.abs(s - 1) > 1e-6) p.push(`atempo=${s}`); return p; }
const f3 = n => (+n).toFixed(3);
function videoChain(c, m, W, H, fps, dur) {
  const t = c.transform || {}, k = c.color || {}, sp = clamp(num(c.speed, 1), 0.25, 4);
  const inT = num(c.in, 0), outT = num(c.out, m.duration);
  const f = [];
  if (m.kind === 'image') f.push('setpts=PTS-STARTPTS');
  else f.push(`trim=start=${f3(inT)}:end=${f3(outT)}`, `setpts=(PTS-STARTPTS)/${sp}`);
  f.push(`fps=${fps}`);
  if (t.fit === 'cover') f.push(`scale=${W}:${H}:force_original_aspect_ratio=increase`, `crop=${W}:${H}`);
  else f.push(`scale=${W}:${H}:force_original_aspect_ratio=decrease`, `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black`);
  f.push('setsar=1');
  if (t.flipH) f.push('hflip'); if (t.flipV) f.push('vflip');
  const rot = clamp(num(t.rotate, 0), -360, 360);
  if (rot) f.push(`rotate=${f3(rot)}*PI/180:ow=iw:oh=ih:c=black`);
  const z = clamp(num(t.scale, 1), 0.2, 4), px = clamp(num(t.x, 0), -1, 1), py = clamp(num(t.y, 0), -1, 1);
  if (z > 1.001) f.push(`scale=${even(W * z)}:${even(H * z)}`, `crop=${W}:${H}:(iw-${W})/2*${f3(1 + px)}:(ih-${H})/2*${f3(1 + py)}`);
  else if (z < 0.999) f.push(`scale=${even(W * z)}:${even(H * z)}`, `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black`);
  const br = clamp(num(k.brightness, 0), -1, 1), co = clamp(num(k.contrast, 1), 0, 3), sa = clamp(num(k.saturation, 1), 0, 3), ga = clamp(num(k.gamma, 1), 0.2, 4);
  if (br || co !== 1 || sa !== 1 || ga !== 1) f.push(`eq=brightness=${f3(br)}:contrast=${f3(co)}:saturation=${f3(sa)}:gamma=${f3(ga)}`);
  const sh = clamp(num(k.shadows, 0), -1, 1), hi = clamp(num(k.highlights, 0), -1, 1);
  if (sh || hi) f.push(`curves=all='0/0 0.25/${f3(clamp(0.25 + 0.15 * sh, 0, 1))} 0.75/${f3(clamp(0.75 + 0.15 * hi, 0, 1))} 1/1'`);
  const tp = clamp(num(k.temperature, 0), -1, 1);
  if (tp) f.push(`colorbalance=rs=${f3(tp * .2)}:bs=${f3(-tp * .2)}:rm=${f3(tp * .25)}:bm=${f3(-tp * .25)}:rh=${f3(tp * .15)}:bh=${f3(-tp * .15)}`);
  const hu = clamp(num(k.hue, 0), -180, 180); if (hu) f.push(`hue=h=${f3(hu)}`);
  const bl = clamp(num(k.blur, 0), 0, 20); if (bl) f.push(`boxblur=${Math.round(bl)}:1`);
  const vg = clamp(num(k.vignette, 0), 0, 1); if (vg) f.push(`vignette=a=${f3(0.9 - 0.65 * vg)}`);
  const fi = clamp(num(c.fadeIn, 0), 0, dur / 2), fo = clamp(num(c.fadeOut, 0), 0, dur / 2);
  if (fi) f.push(`fade=t=in:st=0:d=${f3(fi)}`); if (fo) f.push(`fade=t=out:st=${f3(dur - fo)}:d=${f3(fo)}`);
  f.push('setsar=1', 'format=yuv420p');
  return f.join(',');
}
function renderEdit(body) {
  const P = body.project || {};
  const clips = (Array.isArray(P.clips) ? P.clips : []).slice(0, 60);
  if (!clips.length) throw fail(400, 'Add at least one clip to the timeline.');
  const ratio = { '16:9': [16, 9], '9:16': [9, 16], '1:1': [1, 1], '4:5': [4, 5] }[P.ratio] || [16, 9];
  const short = P.resolution === 1080 ? 1080 : P.resolution === 480 ? 480 : 720;
  const [W, H] = ratio[0] >= ratio[1] ? [even(short * ratio[0] / ratio[1]), even(short)] : [even(short), even(short * ratio[1] / ratio[0])];
  const fps = clamp(Math.round(num(P.fps, 30)), 12, 60);
  return startJob('edit', async (upd) => {
    const inputs = [], fc = [], vlabels = []; let total = 0;
    for (let i = 0; i < clips.length; i++) {
      const c = clips[i], m = findItem(c.mediaId); if (m.kind === 'audio') throw fail(400, `Clip ${i + 1} is an audio file; add it as music instead.`);
      let inT = clamp(num(c.in, 0), 0, m.duration || 1e6), outT = num(c.out, m.duration);
      if (m.kind === 'video') outT = clamp(outT, 0, m.duration);
      if (m.kind === 'image') { inT = 0; outT = clamp(num(c.out, 5), 0.5, 600); }
      if (outT - inT < 0.1) throw fail(400, `Clip ${i + 1} is too short after trimming.`);
      c.in = inT; c.out = outT;
      const sp = clamp(num(c.speed, 1), 0.25, 4), dur = (outT - inT) / sp; total += dur;
      inputs.push(...(m.kind === 'image' ? ['-loop', '1', '-framerate', String(fps), '-t', f3(outT)] : []), '-i', fileOf(m));
      fc.push(`[${i}:v]${videoChain(c, m, W, H, fps, dur)}[v${i}]`);
      let a;
      if (m.hasAudio && m.kind === 'video' && !c.mute) {
        const chain = [`atrim=start=${f3(inT)}:end=${f3(outT)}`, 'asetpts=PTS-STARTPTS', ...atempoChain(sp), `volume=${f3(clamp(num(c.volume, 1), 0, 4))}`];
        const fi = clamp(num(c.fadeIn, 0), 0, dur / 2), fo = clamp(num(c.fadeOut, 0), 0, dur / 2);
        if (fi) chain.push(`afade=t=in:st=0:d=${f3(fi)}`); if (fo) chain.push(`afade=t=out:st=${f3(dur - fo)}:d=${f3(fo)}`);
        chain.push('aresample=48000', 'aformat=sample_fmts=fltp:channel_layouts=stereo');
        a = `[${i}:a]${chain.join(',')}[a${i}]`;
      } else a = `anullsrc=r=48000:cl=stereo,atrim=duration=${f3(dur)},asetpts=PTS-STARTPTS[a${i}]`;
      fc.push(a); vlabels.push(`[v${i}][a${i}]`);
    }
    fc.push(`${vlabels.join('')}concat=n=${clips.length}:v=1:a=1[vc][ac]`);
    let vout = 'vc';
    const texts = (Array.isArray(P.texts) ? P.texts : []).slice(0, 30).filter(t => String(t.text || '').trim());
    const tmpFiles = [];
    texts.forEach((t, i) => {
      const tf = `t_${rid(4)}.txt`; fs.writeFileSync(path.join(TMP, tf), String(t.text).slice(0, 300)); tmpFiles.push(tf);
      const col = /^#[0-9a-fA-F]{6}$/.test(t.color) ? t.color : '#ffffff', size = Math.round(clamp(num(t.size, 48), 8, 300) * H / 1080 * (H > W ? 1.3 : 1));
      const s0 = clamp(num(t.start, 0), 0, total), e0 = clamp(num(t.end, total), s0, total + 1);
      const fontfile = FONT ? `:fontfile='${FONT.replace(/\\/g, '/').replace(/:/g, '\\:')}'` : '';
      fc.push(`[${vout}]drawtext=textfile=${tf}:expansion=none${fontfile}:fontsize=${size}:fontcolor=${col}:x=(w-text_w)*${f3(clamp(num(t.x, .5), 0, 1))}:y=(h-text_h)*${f3(clamp(num(t.y, .85), 0, 1))}:box=${t.box === false ? 0 : 1}:boxcolor=black@0.45:boxborderw=${Math.round(size / 4)}:enable='between(t,${f3(s0)},${f3(e0)})'[vt${i}]`);
      vout = `vt${i}`;
    });
    const music = (Array.isArray(P.music) ? P.music : []).slice(0, 8);
    let aout = 'ac';
    if (music.length) {
      const labels = ['[ac]'];
      music.forEach((mu, j) => {
        const m = findItem(mu.mediaId); if (!m.hasAudio) throw fail(400, `"${m.name}" has no audio.`);
        const idx = clips.length + j;
        inputs.push(...(mu.loop ? ['-stream_loop', '-1'] : []), '-i', fileOf(m));
        const ch = [`atrim=start=${f3(clamp(num(mu.in, 0), 0, m.duration))}`, 'asetpts=PTS-STARTPTS', 'aresample=48000', 'aformat=sample_fmts=fltp:channel_layouts=stereo', `volume=${f3(clamp(num(mu.volume, .5), 0, 4))}`];
        const fi = clamp(num(mu.fadeIn, 0), 0, 60); if (fi) ch.push(`afade=t=in:st=0:d=${f3(fi)}`);
        const st = Math.round(clamp(num(mu.start, 0), 0, total) * 1000); if (st) ch.push(`adelay=${st}:all=1`);
        ch.push('apad'); fc.push(`[${idx}:a]${ch.join(',')}[m${j}]`); labels.push(`[m${j}]`);
      });
      const n = labels.length, fo = clamp(num(P.musicFadeOut, 0), 0, total);
      fc.push(`${labels.join('')}amix=inputs=${n}:duration=first:dropout_transition=0,volume=${n},alimiter=limit=0.95${fo ? `,afade=t=out:st=${f3(Math.max(0, total - fo))}:d=${f3(fo)}` : ''}[am]`);
      aout = 'am';
    }
    const script = `fe_${rid(4)}.txt`; fs.writeFileSync(path.join(TMP, script), fc.join(';\n'));
    const outId = rid(6) + '.mp4';
    upd({ message: 'Rendering timeline', progress: 0.01 });
    try {
      await ffmpeg([...inputs, '-filter_complex_script', script, '-map', `[${vout}]`, '-map', `[${aout}]`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-t', f3(total), path.join(FILES, outId)], { total, upd, cwd: TMP });
    } finally { for (const f of [script, ...tmpFiles]) fs.rmSync(path.join(TMP, f), { force: true }); }
    const it = await register(path.join(FILES, outId), { name: `${slug(P.name || 'edit')}.mp4`, source: 'edit' });
    return { items: [publicItem(it)] };
  });
}

/* ---------- http ---------- */
function serveFile(req, res, abs, { download, name } = {}) {
  let st; try { st = fs.statSync(abs); if (!st.isFile()) throw 0; } catch (e) { return send(res, 404, { error: 'Not found' }); }
  const type = MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream';
  const h = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
  if (download) h['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(name || path.basename(abs))}`;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    let a = m[1] ? +m[1] : st.size - +m[2], b = m[1] && m[2] ? +m[2] : st.size - 1;
    b = Math.min(b, st.size - 1);
    if (a > b || a >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { ...h, 'Content-Range': `bytes ${a}-${b}/${st.size}`, 'Content-Length': b - a + 1 });
    fs.createReadStream(abs, { start: a, end: b }).pipe(res);
  } else { res.writeHead(200, { ...h, 'Content-Length': st.size }); fs.createReadStream(abs).pipe(res); }
}
const hostOk = req => { const h = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase(); return ['localhost', '127.0.0.1', '[::1]'].includes(h) || (env.ALLOWED_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).includes(h); };
const originOk = req => { const o = req.headers.origin; if (!o) return true; try { return new URL(o).host === req.headers.host; } catch (e) { return false; } };
let ytdlp = null;

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x'), p = decodeURIComponent(u.pathname), M = req.method;
    if (!hostOk(req)) return send(res, 403, { error: 'Host not allowed. Set ALLOWED_HOSTS to serve on another hostname.' });
    if (M !== 'GET' && M !== 'HEAD' && !originOk(req)) return send(res, 403, { error: 'Cross-origin request blocked' });

    if (p === '/api/status' && M === 'GET') {
      if (ytdlp === null) ytdlp = await have('yt-dlp');
      return send(res, 200, {
        ffmpeg: await have('ffmpeg', ['-version']), ytdlp, openai: !!OPENAI_KEY(), replicate: !!REPLICATE_KEY(), font: !!FONT,
        imageProvider: OPENAI_KEY() ? 'OpenAI ' + IMAGE_MODEL() : 'Keyless fallback (Pollinations)', videoModel: REPLICATE_KEY() ? VIDEO_MODEL() : null
      });
    }
    if (p === '/api/library' && M === 'GET') return send(res, 200, { items: library.map(publicItem) });
    const mdel = p.match(/^\/api\/library\/([a-f0-9]+)$/);
    if (mdel && M === 'DELETE') {
      const it = findItem(mdel[1]); fs.rmSync(fileOf(it), { force: true }); library = library.filter(x => x !== it); saveLib(); return send(res, 200, { ok: true });
    }
    if (p === '/api/upload' && M === 'POST') {
      const name = decodeURIComponent(String(req.headers['x-filename'] || 'upload')).replace(/[\\/]/g, '_').slice(0, 150);
      const ext = path.extname(name).toLowerCase();
      if (!UPLOAD_EXT.has(ext)) throw fail(400, `Unsupported file type "${ext || 'none'}". Use mp4, mov, mkv, webm, mp3, wav, m4a, png, jpg or webp.`);
      if (+req.headers['content-length'] > MAX_UPLOAD) throw fail(413, 'File is larger than MAX_UPLOAD_MB.');
      const f = rid(6) + ext, abs = path.join(FILES, f); let n = 0;
      try {
        await pipeline(req, new Transform({ transform(c, e, cb) { n += c.length; n > MAX_UPLOAD ? cb(fail(413, 'File is larger than MAX_UPLOAD_MB.')) : cb(null, c); } }), fs.createWriteStream(abs));
        const it = await register(abs, { name, kind: IMAGE_EXT.has(ext) ? 'image' : undefined });
        return send(res, 200, { item: publicItem(it) });
      } catch (e) { fs.rmSync(abs, { force: true }); throw e.status ? e : fail(400, 'Could not read that file: ' + e.message); }
    }
    if (p === '/api/youtube' && M === 'POST') return send(res, 202, { jobId: importYouTube(await readJson(req)).id });
    if (p === '/api/clips/analyze' && M === 'POST') return send(res, 202, { jobId: analyzeClips(await readJson(req)).id });
    if (p === '/api/clips/render' && M === 'POST') return send(res, 202, { jobId: renderClips(await readJson(req)).id });
    if (p === '/api/image' && M === 'POST') return send(res, 202, { jobId: generateImage(await readJson(req)).id });
    if (p === '/api/video' && M === 'POST') return send(res, 202, { jobId: generateVideo(await readJson(req)).id });
    if (p === '/api/edit/render' && M === 'POST') return send(res, 202, { jobId: renderEdit(await readJson(req, 5e6)).id });
    const mj = p.match(/^\/api\/jobs\/([a-f0-9]+)$/);
    if (mj && M === 'GET') { const j = jobs.get(mj[1]); return j ? send(res, 200, j) : send(res, 404, { error: 'Job not found' }); }

    const mf = p.match(/^\/(files|download)\/([a-f0-9]+\.[a-z0-9]+)$/);
    if (mf && (M === 'GET' || M === 'HEAD')) {
      const it = library.find(i => i.file === mf[2]);
      return serveFile(req, res, path.join(FILES, mf[2]), { download: mf[1] === 'download', name: it && it.name });
    }
    if (M === 'GET' || M === 'HEAD') {
      const rel = p === '/' ? 'index.html' : p.slice(1), abs = path.join(ROOT, 'public', rel);
      if (!abs.startsWith(path.join(ROOT, 'public') + path.sep)) return send(res, 403, { error: 'Forbidden' });
      return serveFile(req, res, abs);
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!res.headersSent) send(res, e.status || 500, { error: e.message || 'Server error' });
    else res.end();
  }
});
server.requestTimeout = 0;
server.listen(PORT, HOST, () => {
  console.log(`VibeMval running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log(`  OpenAI key: ${OPENAI_KEY() ? 'set' : 'not set'} | Replicate token: ${REPLICATE_KEY() ? 'set' : 'not set'}`);
});
