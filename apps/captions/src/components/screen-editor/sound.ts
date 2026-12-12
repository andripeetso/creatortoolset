import { ALL_FORMATS, Input, UrlSource, type InputAudioTrack } from "mediabunny";
import { VoiceMono, polishVoice } from "@/lib/screen-sound";
import { openTrackReader } from "@/lib/screen-sound-reader";

const RATE = 48_000;
const CHUNK = 0.4; // seconds of sound made at a time
const AHEAD = 1.2; // seconds of sound kept made ahead of what is heard
const LEAD = 0.15; // a start is heard this long after it is asked for: the sound starts that far into the picture
const SLIP = 0.2; // the sound and the picture this far apart: the sound starts again where the picture is
const SETTLED = 0.5; // this long after a start the picture is really moving: they are lined up once more, closer
const CLOSE = 0.045; // apart by more than this then: the sound starts again (a voice early by 61 ms was measured)

/** The picture's time `media` is heard at the sound clock's time `at`. */
type Line = { media: number; at: number };
/**
 * Where the sound is, around a jump the player knows of ahead: what sounds `now`, what will from the jump's moment
 * (`next`), and for a moment after it what did before (`was`, until the sound clock's `until`).
 */
export type Lines = { now: Line; next: Line | null; was: (Line & { until: number }) | null };

/**
 * How far the picture's time `t` is from the sound at the sound clock's `at`. Around a planned jump the two do not
 * jump in the same instant (they may be up to CLOSE apart): the picture goes by the sound of whichever side of the
 * jump it is on.
 */
export function apart(l: Lines, at: number, t: number, rate = 1): number {
  const off = (m: Line | null) => (m ? Math.abs(m.media + (at - m.at) * rate - t) : Infinity);
  return Math.min(off(l.now), off(l.next), l.was && at < l.was.until ? off(l.was) : Infinity);
}

/** The lines at the sound clock's `at`: past a planned jump what followed it sounds now, and what sounded before is kept `slack` seconds more. */
export function moved(l: Lines, at: number, slack: number): Lines {
  if (l.next && at >= l.next.at) return { now: l.next, next: null, was: { ...l.now, until: at + slack } };
  return l.was && at >= l.was.until ? { ...l, was: null } : l;
}

/**
 * Told at the sound clock's `at` that the picture will go from `from` to `to`: the sound clock's time to plan the
 * jump for. "kept": nothing to do: it is planned; or too near to make; or the sound has just made it and the picture
 * not quite, so it is that jump told again (counted from where the sound now is, it would be planned a whole round
 * ahead). "anew": another jump than the one planned.
 */
export function jumpPlan(l: Lines, at: number, from: number, to: number, rate = 1): number | "kept" | "anew" {
  if (l.was && at < l.was.until) return "kept";
  const when = l.now.at + (from - l.now.media) / rate;
  if (l.next) return Math.abs(l.next.media - to) > 0.001 || Math.abs(l.next.at - when) > 0.02 ? "anew" : "kept";
  return when - at < 0.05 ? "kept" : when;
}

/**
 * The recording's sound while it is edited: the same mix the export writes (lib/screen-sound.ts), the voice in both
 * ears and the sound the Mac or the device played, each with its own switch. The video elements play nothing: a
 * video element plays only the file's first sound track (measured in the Mac's own WebKit: turning its tracks on and
 * off changes nothing that is heard), and a voice recorded on one channel of an audio interface in one ear.
 * It follows the picture's clock (`follow`, every screen refresh), so play, pause, a jump, the loop and the trim all
 * come to it the same way; a jump the player knows of ahead is told to it (`plan`), and the sound goes on through it. `works` is false where the sound cannot be played like this (no Web Audio, a sound track
 * this browser cannot decode): the video then plays its own first track, as before.
 */
export class SoundPlayer {
  readonly works: Promise<boolean>;
  private ctx: AudioContext | null = null;
  private input: Input | null = null;
  private tracks: Promise<InputAudioTrack[]>;
  private voiceGain: GainNode | null = null;
  private soundGain: GainNode | null = null;
  private out: GainNode | null = null;
  /** Each start counts up: an older one that is still making sound stops. */
  private run = 0;
  /** Where the sound is (null: nothing sounds). */
  private lines: Lines | null = null;
  /** The sound being made: it ends at `until` (the context's time) once a jump is planned. `then`: what follows it. */
  private now = { until: Infinity };
  private then: { until: number } | null = null;
  /** When to line the sound up with the picture once more (the context's time; 0: not to). */
  private recheck = 0;
  private playing = new Set<AudioBufferSourceNode>();
  private readers: { close: () => void }[] = [];
  private ready = false;
  private voiceTrack: number | null;
  private soundTrack: number | null;
  private length: () => number;

  constructor(url: string, tracks: { voice: number | null; sound: number | null }, length: () => number) {
    this.voiceTrack = tracks.voice;
    this.soundTrack = tracks.sound;
    this.length = length;
    try {
      this.ctx = new AudioContext();
      const ctx = this.ctx;
      this.out = ctx.createGain();
      this.out.connect(ctx.destination);
      const mix = ctx.createGain();
      mix.connect(this.out);
      this.voiceGain = ctx.createGain();
      this.soundGain = ctx.createGain();
      this.voiceGain.connect(mix);
      this.soundGain.connect(mix);
      // the scratch tests listen here (before the editor's own mute); nothing in the app sets it
      (window as unknown as { __screenSoundTap?: (node: AudioNode) => void }).__screenSoundTap?.(mix);
    } catch {
      this.ctx = null;
    }
    this.input = this.ctx ? new Input({ source: new UrlSource(url), formats: ALL_FORMATS }) : null;
    const found = this.input ? this.input.getAudioTracks() : Promise.resolve([] as InputAudioTrack[]);
    this.tracks = found;
    this.works = (async () => {
      if (!this.ctx || (tracks.voice === null && tracks.sound === null)) return false;
      const all = await found.catch(() => [] as InputAudioTrack[]);
      for (const n of [tracks.voice, tracks.sound]) {
        if (n === null) continue;
        const track = all[n];
        if (!track || !(await track.canDecode().catch(() => false))) return false;
      }
      this.ready = true;
      return true;
    })();
    // a page that may not start sound by itself starts it with the first press in it
    const wake = () => void this.ctx?.resume().catch(() => {});
    window.addEventListener("pointerdown", wake, { once: true, capture: true });
    window.addEventListener("keydown", wake, { once: true, capture: true });
  }

  /** Which of the recorded sounds are heard: at once, also while it plays. */
  setHeard(voice: boolean, sound: boolean) {
    if (this.voiceGain) this.voiceGain.gain.value = voice ? 1 : 0;
    if (this.soundGain) this.soundGain.gain.value = sound ? 1 : 0;
  }

  private speed = 1;
  private polish = false;
  setPlayback(speed: number, polish: boolean) {
    if (speed === this.speed && polish === this.polish) return;
    this.stop();
    this.speed = speed;
    this.polish = polish;
  }

  setMuted(muted: boolean) {
    if (this.out) this.out.gain.value = muted ? 0 : 1;
  }

  /** The picture is `running` and at `t`: the sound starts, stops or starts again where the picture is. */
  follow(running: boolean, t: number) {
    const ctx = this.ctx;
    if (!this.ready || !ctx) return;
    if (!running) {
      if (this.lines) this.stop();
      return;
    }
    if (this.lines) {
      const off = apart(this.lines, ctx.currentTime, t, this.speed);
      const lines = moved(this.lines, ctx.currentTime, SLIP);
      if (lines.now !== this.lines.now) {
        // the planned jump is made: what was made to follow it is what sounds, and it is lined up with the picture
        // once more when that has had time to jump too (a second video that came late leaves the sound ahead)
        this.now = this.then ?? this.now;
        this.then = null;
        this.recheck = ctx.currentTime + SETTLED;
      }
      this.lines = lines;
      // a video that was just told to play takes a moment to move: once it does, the sound is lined up again
      const settled = this.recheck > 0 && ctx.currentTime >= this.recheck;
      if (settled) this.recheck = 0;
      if (off < (settled ? CLOSE : SLIP)) return;
      return this.start(t, !settled);
    }
    this.start(t, true);
  }

  /**
   * The picture will go from `at` to `to` without stopping (a part taken out is passed, the loop turns): the sound
   * made so far ends at `at`, and what follows `to` is made ready to be heard from that very moment. A jump that is
   * not planned is a new start, heard LEAD later: the first 0.15 s after every cut was silent.
   */
  plan(at: number, to: number) {
    const ctx = this.ctx;
    if (!this.ready || !ctx || !this.lines) return;
    const when = jumpPlan(this.lines, ctx.currentTime, at, to, this.speed);
    if (when === "kept") return;
    if (when === "anew") return this.stop(); // the sound starts anew at the picture, as for any jump
    this.lines = { ...this.lines, next: { media: to, at: when } };
    this.now.until = when;
    for (const s of this.playing) {
      try {
        s.stop(when);
      } catch {
        // ended already
      }
    }
    this.then = { until: Infinity };
    void this.make(this.run, to, when, this.then);
  }

  private start(t: number, recheck: boolean) {
    const ctx = this.ctx;
    if (!ctx) return;
    this.stop();
    this.recheck = recheck ? ctx.currentTime + LEAD + SETTLED : 0;
    const run = ++this.run;
    void ctx.resume().catch(() => {});
    const media = t + LEAD*this.speed;
    const at = ctx.currentTime + LEAD;
    this.lines = { now: { media, at }, next: null, was: null };
    this.now = { until: Infinity };
    void this.make(run, media, at, this.now);
  }

  private async make(run: number, media: number, at: number, part: { until: number }) {
    const ctx = this.ctx;
    if (!ctx) return;
    const all = await this.tracks;
    const open = async (n: number | null) => (n === null || !all[n] ? null : await openTrackReader(all[n], media));
    const [voice, sound] = await Promise.all([open(this.voiceTrack), open(this.soundTrack)]);
    if (run !== this.run) {
      voice?.close();
      sound?.close();
      return;
    }
    const mine: { close: () => void }[] = [voice, sound].filter((r): r is NonNullable<typeof r> => !!r);
    this.readers.push(...mine);
    const mono = new VoiceMono();
    const n = Math.round(CHUNK * RATE);
    for (let i = 0; run === this.run; i++) {
      const from = media + i * CHUNK * this.speed;
      if (from > this.length() + 0.5) break;
      const when = at + i * CHUNK;
      while (run === this.run && when < part.until && when - ctx.currentTime > AHEAD) await new Promise((r) => setTimeout(r, 100));
      if (run !== this.run || when >= part.until) break;
      const parts: [AudioNode | null, Float32Array[]][] = [];
      if (voice) parts.push([this.voiceGain, [polishVoice(mono.mix(await voice.reader.read(from, n, RATE / this.speed)), this.polish)]]);
      if (sound) parts.push([this.soundGain, await sound.reader.read(from, n, RATE / this.speed)]);
      if (run !== this.run) break;
      for (const [into, planes] of parts) {
        if (!into) continue;
        const buffer = ctx.createBuffer(planes.length, n, RATE);
        planes.forEach((p, c) => buffer.copyToChannel(p as Float32Array<ArrayBuffer>, c));
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(into);
        // made late (a busy Mac): the part already gone is left out, so it stays with the picture
        const late = ctx.currentTime - when;
        if (late >= CHUNK) continue;
        source.start(Math.max(when, ctx.currentTime), Math.max(0, late));
        if (part.until < Infinity) source.stop(part.until);
        this.playing.add(source);
        source.onended = () => this.playing.delete(source);
      }
    }
    // Made to its end (a planned jump's moment, the recording's end): its decoders are closed now, not at the next
    // stop. Playing round over parts taken out never stops, and left one more open at every jump.
    if (run !== this.run) return; // stopped: `stop` has closed them
    mine.forEach((r) => r.close());
    this.readers = this.readers.filter((r) => !mine.includes(r));
  }

  private stop() {
    this.run++;
    this.lines = this.then = null;
    this.recheck = 0;
    this.playing.forEach((s) => {
      try {
        s.stop();
      } catch {
        // not started yet
      }
    });
    this.playing.clear();
    this.readers.forEach((r) => r.close());
    this.readers = [];
  }

  dispose() {
    this.stop();
    this.input?.dispose();
    void this.ctx?.close().catch(() => {});
    this.ctx = null;
  }
}
