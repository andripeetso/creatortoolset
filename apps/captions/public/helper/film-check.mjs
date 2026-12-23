// Shared by the editor and the standalone helper on the computer holding the file.
// Sample the decoded pictures. Source names and container metadata play no part.
import { pathToFileURL } from "node:url";

const fps = 6, width = 24, height = 16, stride = width * height;
export const sampleArgs = ["-map", "0:v:0", "-vf", "fps=" + fps + ",scale=24:16:flags=area,format=gray", "-f", "rawvideo", "pipe:1"];

function distance(a, b) {
  let sum = 0;
  for (let k = 0; k < a.length; k++) sum += Math.abs(a[k] - b[k]);
  return sum / a.length;
}

// Compare whole frames and shallow centre crops. Normalize brightness to tolerate
// small grading changes. A hold or a static title alone is not a replay.
function view(data, offset, margin) {
  const image = new Float32Array(48);
  let sum = 0;
  for (let y = 0; y < 6; y++) {
    const sy = margin + (y + 0.5) * (height - margin * 2) / 6 - 0.5;
    const row = Math.floor(sy), dy = sy - row;
    for (let x = 0; x < 8; x++) {
      const sx = margin * 1.5 + (x + 0.5) * (width - margin * 3) / 8 - 0.5;
      const col = Math.floor(sx), dx = sx - col;
      const at = offset + row * width + col;
      const pixel = ((1 - dx) * data[at] + dx * data[at + 1]) * (1 - dy)
        + ((1 - dx) * data[at + width] + dx * data[at + width + 1]) * dy;
      image[y * 8 + x] = pixel;
      sum += pixel;
    }
  }
  for (let i = 0; i < image.length; i++) image[i] -= sum / image.length;
  return image;
}

function frameDelta(bytes, a, b) {
  let sum = 0;
  for (let k = 0; k < stride; k++) sum += Math.abs(bytes[a + k] - bytes[b + k]);
  return sum / stride;
}

export function comparePictures(bytes) {
  const count = Math.floor(bytes.length / stride);
  const views = Array.from({ length: count }, (_, i) => [0, 1, 2].map(m => view(bytes, i * stride, m)));
  const hits = [], seen = new Map();
  const seconds = i => +(i / fps).toFixed(3);
  // Each gap and pair of crops compares the same two sequences at successive starts.
  const retry = new Uint32Array(count * 9);
  const prefix = new Float64Array(count + 1);
  let through = 0;
  for (let i = 0; i < count; i++) {
    for (let crop = 0; crop < views[i].length; crop++) {
      const frame = views[i][crop];
      // Three independent bands of the average hash retrieve candidate starts.
      // Store first and latest matches so busy static scenes never grow a quadratic list.
      for (let band = 0; band < 3; band++) {
        let key = band + 1;
        for (let k = band; k < 48; k += 3) key = key * 2 + +(frame[k] > 0);
        const pair = seen.get(key);
        const current = { i, crop };
        seen.set(key, [pair?.[0] ?? current, current]);
        if (!pair || i < through || i + fps > count) continue;
        for (const old of pair) {
          const gap = i - old.i;
          if (gap < fps || (crop && old.crop)) continue;
          const alignment = gap * 9 + crop * 3 + old.crop;
          if (retry[alignment] > i) continue;
          retry[alignment] = i + 1;
          if (distance(frame, views[old.i][old.crop]) > 8) continue;
          let n = 0, changes = 0, last = frame, error = 0;
          while (n < gap && i + n < count && (n < fps || changes >= 3)) {
            const next = views[i + n][crop];
            const diff = distance(next, views[old.i + n][old.crop]);
            if (diff > 9) break;
            error += diff;
            prefix[n + 1] = error;
            if (distance(next, last) > 5) { changes++; last = next; }
            n++;
          }
          if (n < fps || changes < 3) continue;
          if (error > n * 4.5) {
            // Stop skipping as soon as a suffix could pass. At the gap limit the
            // new window can extend, so allow every additional frame a perfect match.
            const limit = n === gap ? count - i : n;
            let skip = 1;
            while (skip < n && error - prefix[skip] > 4.5 * Math.min(n, limit - skip)) skip++;
            retry[alignment] = i + skip;
            continue;
          }
          hits.push({ from_s: seconds(old.i), at_s: seconds(i), duration_s: seconds(n) });
          through = i + n;
          break;
        }
      }
    }
  }
  const isBlack = Array.from({ length: count }, (_, i) => bytes.subarray(i * stride, (i + 1) * stride).every(v => v < 28));
  const black = [];
  for (let i = 0; i < count;) {
    const start = i;
    while (i < count && isBlack[i]) i++;
    if (i - start >= fps / 2) black.push({ at_s: seconds(start), duration_s: seconds(i - start) });
    i++;
  }
  // Detect sustained frozen or near-static stretches (e.g. static cards with tiny zoompan) >= 2.0s.
  const still = [];
  let stillFrames = 0;
  for (let i = 0; i < count;) {
    if (isBlack[i]) { i++; continue; }
    let j = i + 1, sum = 0;
    while (j < count && !isBlack[j]) {
      const d = frameDelta(bytes, (j - 1) * stride, j * stride);
      if (d >= 0.9) break;
      sum += d;
      j++;
    }
    const len = j - i;
    if (len >= fps * 2) {
      const avg = +(sum / (len - 1)).toFixed(2);
      still.push({ at_s: seconds(i), duration_s: seconds(len), avg_delta: avg, kind: avg <= 0.15 ? "frozen" : "near_static" });
      stillFrames += len;
    }
    i = j;
  }
  const still_ratio = count ? +(stillFrames / count).toFixed(3) : 0;
  return { samples: count, fps, matches: hits, black, still, still_ratio };
}

export function parseAudioMetrics(stderr, durationS = 0) {
  const silences = [];
  let openStart = null;
  for (const line of stderr.split("\n")) {
    const startMatch = line.match(/silence_start:\s*(-?\d+(?:\.\d+)?)/);
    if (startMatch) openStart = +startMatch[1];
    const endMatch = line.match(/silence_end:\s*(-?\d+(?:\.\d+)?)\s*\|\s*silence_duration:\s*(-?\d+(?:\.\d+)?)/);
    if (endMatch) {
      const end = +endMatch[1], dur = +endMatch[2];
      const start = openStart !== null ? openStart : Math.max(0, +(end - dur).toFixed(3));
      silences.push({ start_s: +start.toFixed(3), end_s: +end.toFixed(3), duration_s: +dur.toFixed(3) });
      openStart = null;
    }
  }
  if (openStart !== null && durationS > openStart + 0.45) {
    silences.push({ start_s: +openStart.toFixed(3), end_s: +durationS.toFixed(3), duration_s: +(durationS - openStart).toFixed(3) });
  }
  const summaryIdx = stderr.lastIndexOf("Summary:");
  const summary = summaryIdx >= 0 ? stderr.slice(summaryIdx) : stderr;
  const lufsMatch = summary.match(/Integrated loudness:[\s\S]*?\bI:\s*(-?\d+(?:\.\d+)?)\s*LUFS/)
    ?? summary.match(/^\s*I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/m);
  const peakMatch = summary.match(/True peak:[\s\S]*?\bPeak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/)
    ?? summary.match(/^\s*Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/m);
  return {
    integrated_lufs: lufsMatch ? +(+lufsMatch[1]).toFixed(1) : null,
    true_peak_dbfs: peakMatch ? +(+peakMatch[1]).toFixed(1) : null,
    silences,
  };
}

// Say how many there are: a short list alone reads as the whole problem.
export function listed(items, line, most = 12) {
  const more = items.length - most;
  return `${items.length} in total: ${items.slice(0, most).map(line).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

export function formatStillSummary(pictures) {
  if (!pictures || typeof pictures !== "object" || !pictures.still?.length) return null;
  const pct = Math.round((pictures.still_ratio || 0) * 100);
  const sample = listed(pictures.still, s => `${s.at_s}s for ${s.duration_s}s (${s.kind})`);
  return `Frozen/near-static stretch(es) (${pct}% of video), ${sample}. Inspect multiple frames to confirm intentional hold vs lifeless static slide.`;
}

export function summarizeIssues({ pictures, audioMetrics, durationS = 0 }) {
  const issues = [];
  if (pictures && typeof pictures === "object") {
    if (pictures.black?.length) {
      issues.push(`Black segment(s), ${listed(pictures.black, b => `${b.at_s}s (${b.duration_s}s)`)}.`);
    }
    if (pictures.matches?.length) {
      issues.push(`Possible replay(s), ${listed(pictures.matches, m => `${m.at_s}s repeats ${m.from_s}s (${m.duration_s}s)`)}. Compare both times with sound.`);
    }
    const stillNote = formatStillSummary(pictures);
    if (stillNote) issues.push(stillNote);
  }
  if (audioMetrics) {
    // Ignore brief (< 1.5s) leading/trailing fade-in/out padding, but catch mid-video gaps >= 0.55s and long muted intros/outros >= 1.5s.
    const notableSilences = (audioMetrics.silences || []).filter(s => {
      const atEdge = s.start_s < 0.25 || (durationS > 0 && s.end_s > durationS - 0.35);
      return atEdge ? s.duration_s >= 1.5 : s.duration_s >= 0.55;
    });
    if (notableSilences.length) {
      issues.push(`Silence gap(s), ${listed(notableSilences, s => `${s.start_s}s–${s.end_s}s (${s.duration_s}s)`)}. Listen for accidental dead air or muted intro/outro.`);
    }
    if (audioMetrics.true_peak_dbfs !== null && audioMetrics.true_peak_dbfs > -1.0) {
      issues.push(`Audio true peak (${audioMetrics.true_peak_dbfs} dBFS) is close to or above 0 dBFS.`);
    }
    if (audioMetrics.integrated_lufs !== null && (audioMetrics.integrated_lufs < -22 || audioMetrics.integrated_lufs > -10.5)) {
      issues.push(`Integrated loudness (${audioMetrics.integrated_lufs} LUFS) is outside typical -22 to -10.5 LUFS range.`);
    }
  }
  return issues;
}

// Invoked only as an explicit local command. Importing the detector in the server
// never starts a process. The app uses its own cancellable media queue.
if (process.argv[1]?.endsWith("/film-check.mjs") && import.meta.url === pathToFileURL(process.argv[1]).href) {
  inspectLocal().catch(error => { console.error(error.message); process.exitCode = 1; });
}

async function inspectLocal() {
  const { execFileSync } = await import("node:child_process");
  const { mkdirSync, statSync } = await import("node:fs");
  const { resolve, join } = await import("node:path");
  const framesOnly = process.argv[2] === "--frames";
  const [file, dir, ...times] = process.argv.slice(framesOnly ? 3 : 2);
  if (!file || (framesOnly && (!dir || !times.length)) || times.some(t => !Number.isFinite(+t) || +t < 0)) throw Error("Give FILE [NEW_FRAME_FOLDER SECONDS ...]");
  const input = resolve(file);
  const probe = JSON.parse(execFileSync("ffprobe", ["-v","error","-show_entries","stream=codec_type,codec_name,width,height:format=duration","-of","json",input], { encoding: "utf8" }));
  const ff = args => execFileSync("ffmpeg", ["-nostdin","-hide_banner","-v","error",...args], { maxBuffer: 1024 ** 3 });
  const report = { ...probe, pictures: framesOnly ? "Frames only" : comparePictures(ff(["-i",input,...sampleArgs])), audio: framesOnly ? "Unchecked" : "No audio stream", frames: [] };
  if (!framesOnly && !report.pictures.samples) throw Error("No video samples were decoded.");
  const durationS = Number(probe?.format?.duration)
    || (typeof report.pictures === "object" && report.pictures.fps ? report.pictures.samples / report.pictures.fps : 0);
  if (!framesOnly && probe.streams.some(s => s.codec_type === "audio")) {
    // Silence boundaries and levels are evidence for listening, never a claim that a cue sounds right.
    const { spawnSync } = await import("node:child_process");
    const run = spawnSync("ffmpeg", ["-nostdin","-hide_banner","-nostats","-i",input,"-vn","-af","silencedetect=n=-38dB:d=0.45,ebur128=peak=true:framelog=verbose","-f","null","-"], { encoding: "utf8", maxBuffer: 1024 ** 3 });
    if (run.status !== 0) throw Error(run.error?.message || run.stderr);
    report.audio = run.stderr.split("\n").filter(line => /silence_(start|end)|LUFS|dBFS/.test(line)).map(line => line.trim());
    report.audio_metrics = parseAudioMetrics(run.stderr, durationS);
  }
  if (!framesOnly) {
    report.issues = summarizeIssues({ pictures: report.pictures, audioMetrics: report.audio_metrics, durationS });
  }
  if (dir && times.length) {
    mkdirSync(dir);
    for (const [i, time] of times.entries()) {
      const image = resolve(join(dir, i + ".jpg"));
      ff(["-n","-ss",time,"-i",input,"-frames:v","1","-vf","scale='min(iw,1280)':-2","-q:v","2",image]);
      if (!statSync(image).size) throw Error("No frame at " + time);
      report.frames.push({ at_s: +time, image });
    }
  }
  console.log(JSON.stringify(report));
}
