// One video file on two <video> elements that take turns.
//
// Why two: in the Mac app's web view a video that has played and is then moved (a jump on the timeline, a loop's turn,
// the element's own `loop`) runs for about 0.34 s after it starts again, stands still for 0.24 s, and goes on. That is
// the web view's own doing: a bare <video> does it with any file, whatever the order of pause, move and play. A video
// that has not played since it was loaded starts cleanly, also from a place it was moved to first. So the one that is
// not showing is kept loaded and unplayed, and takes over whenever playing has to start somewhere else; the one that
// played is then loaded again and becomes the spare. Measured in the Mac's own WebKit on the videos' clocks: the
// longest standstill after a turn is 0 to 72 ms this way, 240 ms with one element.

type Slot = { el: HTMLVideoElement; loaded: Promise<void>; played: boolean; jumped: boolean };

const once = (el: HTMLVideoElement, event: string) => new Promise<void>((done) => el.addEventListener(event, () => done(), { once: true }));

export type DeckEvents = {
  /** The showing video began to play, stopped, landed after a move, or has its first frame. */
  play: () => void;
  pause: () => void;
  seeked: () => void;
  loaded: () => void;
  ended: () => void;
  /** The file's own length, once known. */
  duration: (seconds: number) => void;
  error: () => void;
};

export class Deck {
  private slots: Slot[];
  private on = 0;
  /** Every play, pause and takeover takes a number; an older one that wakes up late gives way to the newer. */
  private turn = 0;
  /** The spare has been started for a loop's turn and has not taken over yet. */
  private handing = false;
  /** Where the spare waits (the start of the kept part while it plays; where the showing one stands while it does not). */
  private parkAt = 0;
  /** When a spare that is late began to be waited for (arrived); 0: none is. */
  private waited = 0;
  /** When the spare was started for a turn, and where it stood then. */
  private began = 0;
  private from = 0;
  /** Seconds a started spare took to get going, the last time (until one has: a small file's, in the Mac's own WebKit). */
  private lag = 0.03;
  private follow = 0;
  private renewing = 0;
  private muted: boolean;
  private gone = false;
  private url: string;
  private sound: boolean;
  private events: DeckEvents;

  constructor(holder: HTMLElement, url: string, sound: boolean, muted: boolean, events: DeckEvents) {
    this.url = url;
    this.sound = sound;
    this.events = events;
    this.muted = muted;
    this.slots = [this.make(holder), this.make(holder)];
    this.applySound();
  }

  /** The video whose picture and sound are on. */
  get el(): HTMLVideoElement {
    return this.slots[this.on].el;
  }

  private get showing(): Slot {
    return this.slots[this.on];
  }

  private get spare(): Slot {
    return this.slots[1 - this.on];
  }

  private make(holder: HTMLElement): Slot {
    const el = document.createElement("video");
    el.crossOrigin = "anonymous";
    el.playsInline = true;
    el.preload = "auto";
    el.muted = true;
    // never display: none, which stops the web view decoding it
    el.className = "pointer-events-none absolute left-0 top-0 h-px w-px opacity-0";
    const slot: Slot = { el, loaded: Promise.resolve(), played: false, jumped: false };
    const shows = () => !this.gone && this.showing === slot;
    el.addEventListener("playing", () => (slot.played = true));
    el.addEventListener("play", () => shows() && this.events.play());
    el.addEventListener("pause", () => shows() && this.events.pause());
    el.addEventListener("seeked", () => shows() && this.events.seeked());
    el.addEventListener("loadeddata", () => shows() && this.events.loaded());
    el.addEventListener("ended", () => shows() && this.events.ended());
    el.addEventListener("error", () => shows() && this.events.error());
    el.addEventListener("loadedmetadata", () => Number.isFinite(el.duration) && el.duration > 0 && this.events.duration(el.duration));
    holder.appendChild(el);
    this.load(slot);
    return slot;
  }

  /** Loads the slot's video (again): it has not played, and has not been moved, until it does. */
  private load(slot: Slot) {
    slot.played = false;
    slot.jumped = false;
    slot.loaded = new Promise<void>((done) => {
      const ok = () => {
        slot.el.removeEventListener("loadeddata", ok);
        slot.el.removeEventListener("error", ok);
        done();
      };
      slot.el.addEventListener("loadeddata", ok);
      slot.el.addEventListener("error", ok);
    });
    if (slot.el.getAttribute("src") !== this.url) slot.el.src = this.url;
    else slot.el.load();
  }

  private applySound() {
    this.showing.el.muted = !this.sound || this.muted;
    this.spare.el.muted = true;
  }

  setMuted(muted: boolean) {
    this.muted = muted;
    this.applySound();
  }

  /** Whether the showing video plays its own sound (off while the editor plays the sound itself: sound.ts). */
  setSound(on: boolean) {
    this.sound = on;
    this.applySound();
  }

  /** Moves the showing video while it is not playing (the picture follows a drag at once). */
  seek(t: number) {
    const a = this.showing;
    a.el.currentTime = t;
    if (a.played) a.jumped = true;
    // the spare is brought to the same place a moment later, ready to take over when Play is pressed
    this.park(t, 150);
  }

  /** Where the spare should wait. It goes there once it is loaded and unplayed (after `wait` ms without a newer place). */
  park(t: number, wait = 0) {
    if (wait === 0 && t === this.parkAt) return; // asked on every frame while it plays: nothing new
    this.parkAt = t;
    window.clearTimeout(this.follow);
    this.follow = window.setTimeout(() => void this.settle(), wait);
  }

  private async settle() {
    const s = this.spare;
    if (this.handing || this.gone) return;
    // one that has just handed over is loaded again by `renew`, a little later: not here, at once
    if (s.played && this.renewing) return;
    if (s.played) this.load(s);
    await s.loaded;
    if (this.gone || this.handing || this.spare !== s || s.played) return;
    if (Math.abs(s.el.currentTime - this.parkAt) > 0.02 && !s.el.seeking) s.el.currentTime = this.parkAt;
  }

  /**
   * Starts playing where the showing video stands. If that one has played and been moved since, the spare takes
   * over at the same place (a moment's wait while it gets there). Resolves false when a newer play or pause came.
   */
  async play(): Promise<boolean> {
    const mine = ++this.turn;
    window.clearTimeout(this.follow);
    const a = this.showing;
    if (!(a.played && a.jumped)) {
      await a.el.play();
      return mine === this.turn;
    }
    const at = a.el.currentTime;
    const s = this.spare;
    if (s.played) this.load(s);
    await s.loaded;
    if (mine !== this.turn || this.gone) return false;
    // A move already under way (the spare following the showing one) is waited for, never doubled: a second move
    // made on top of it lets Play start on the first one's landing, and the video then stands still when the second
    // lands (0.3 to 0.6 s, measured).
    while (s.el.seeking) {
      await once(s.el, "seeked");
      if (mine !== this.turn || this.gone) return false;
    }
    if (Math.abs(s.el.currentTime - at) > 0.02) {
      s.el.currentTime = at;
      await once(s.el, "seeked");
      if (mine !== this.turn || this.gone) return false;
    }
    this.on = 1 - this.on;
    this.applySound();
    await s.el.play();
    this.renew(a); // the one that played becomes the spare, unplayed again
    return mine === this.turn;
  }

  pause() {
    this.turn++;
    if (this.handing) {
      // a turn in the making is called off: its spare has begun to play, so it is loaded again
      this.handing = false;
      this.spare.el.pause();
      this.load(this.spare);
    }
    this.showing.el.pause();
  }

  /** The spare stands loaded, unplayed and at its place: a loop's turn can be handed to it. Moves it there if it is not. */
  canTurn(): boolean {
    const s = this.spare;
    if (this.handing || s.played || s.el.readyState < 2 || s.el.seeking) return false;
    if (Math.abs(s.el.currentTime - this.parkAt) > 0.02) {
      s.el.currentTime = this.parkAt;
      return false;
    }
    return true;
  }

  /**
   * Starts the spare for a turn. It waits a run-up before the place it takes over at (`park`), and is started
   * `lead` seconds before the showing video ends its part: it then plays up to that place unseen and unheard, and
   * stands at it, already running, when the showing one is at its end. Measured in the Mac's own WebKit: a spare
   * that waited at the place itself came in 175 to 195 ms past it.
   */
  beginTurn() {
    this.handing = true;
    this.waited = 0;
    this.began = performance.now();
    this.from = this.spare.el.currentTime;
    void this.spare.el.play().catch(() => {});
  }

  /** How long before the place it takes over at a spare is started: the run-up to `to`, and what it took to get going the last time. */
  lead(to: number): number {
    return Math.max(0, to - this.parkAt) + this.lag;
  }

  /** The started spare has run up to `to` and may take over; one that is not there in half a second takes over as it is. */
  arrived(to: number): boolean {
    if (!this.handing || this.spare.el.currentTime >= to - 0.004) return true;
    this.waited ||= performance.now();
    return performance.now() - this.waited > 500;
  }

  get turning(): boolean {
    return this.handing;
  }

  /** The spare takes over: the loop has turned. */
  finishTurn() {
    if (!this.handing) return;
    this.handing = false;
    const old = this.showing;
    // what it took to get going: the time since it was started, less how far it has played (0.03 to 0.4 s)
    const ran = this.spare.el.currentTime - this.from;
    if (ran > 0) this.lag = Math.min(0.5, Math.max(0, (performance.now() - this.began) / 1000 - ran));
    this.on = 1 - this.on;
    this.applySound();
    old.el.pause();
    this.renew(old);
  }

  /**
   * The slot that played is loaded again, a little later: loading it at the moment the other one starts made that
   * one stand still about 0.3 s in, one start in four (measured). A quarter second later it does not (measured in
   * the Mac's own WebKit on a 3664×2262 recording: 112 turns, none stood), and it is ready again in time for a kept
   * part of one second: with 1.2 s here, a part under 1.9 s had its picture stand a third of a second at its end.
   */
  private renew(slot: Slot) {
    window.clearTimeout(this.renewing);
    this.renewing = window.setTimeout(() => {
      this.renewing = 0;
      // not the one that is on, nor one already loaded again and started for the next turn (loading it then
      // stopped the turn, and the playing with it)
      if (this.gone || this.showing === slot || !slot.played) return;
      this.load(slot);
      void this.settle();
    }, 250);
  }

  dispose() {
    this.gone = true;
    window.clearTimeout(this.follow);
    window.clearTimeout(this.renewing);
    for (const { el } of this.slots) {
      el.pause();
      el.removeAttribute("src");
      el.load();
      el.remove();
    }
  }
}
