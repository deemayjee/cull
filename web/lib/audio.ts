/**
 * The theme.
 *
 * Two sources, in order of preference. If `public/theme.mp3` exists it is played and
 * looped — that is where a licensed track goes. Otherwise this synthesises one: a
 * music-box waltz over a drone that sours underneath it, which is the register the show
 * works in without being the show's music. The real cues are copyrighted and are not
 * shipped here.
 *
 * Nothing starts without a gesture. Browsers refuse audio until the user has clicked
 * something, which is the other reason the splash screen has an Enter button.
 */

const A4 = 440;
const note = (semitonesFromA4: number) => A4 * Math.pow(2, semitonesFromA4 / 12);

/** [semitones from A4, beats]. A rest is `null`. */
type Step = readonly [number | null, number];

/** Eight bars of 3/4 — childlike, then a shade darker the second time round. */
const MELODY: readonly Step[] = [
  [7, 1], [0, 0.5], [3, 0.5], [2, 1],
  [3, 1], [7, 0.5], [5, 0.5], [3, 1],
  [2, 1], [0, 0.5], [2, 0.5], [3, 1],
  [0, 2], [null, 1],
  [7, 1], [0, 0.5], [3, 0.5], [2, 1],
  [5, 1], [8, 0.5], [7, 0.5], [5, 1],
  [3, 1], [2, 0.5], [0, 0.5], [-1, 1],
  [0, 2], [null, 1],
];

/** One root per bar: Am, F, E, Am — the oldest sad waltz there is. */
const BASS = [-24, -28, -29, -24, -24, -28, -29, -24];

const BEAT = 0.42; // seconds — about 143bpm, a nursery rhyme wound slightly too tight
const BARS = BASS.length;
const LOOP = BARS * 3 * BEAT;
/** How far ahead of the audio clock notes are committed. Also how much a stop must undo. */
const LOOKAHEAD = 1.5;
/** Long enough not to click, short enough that a toggle feels immediate. */
const FADE = 0.12;

export class Theme {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private element: HTMLAudioElement | null = null;
  private timer: number | null = null;
  private nextLoopAt = 0;
  private on = false;
  /**
   * Every note currently queued on the audio clock.
   *
   * Scheduling runs ahead of playback by up to `LOOKAHEAD`, so at any moment there is more
   * music committed than has been heard. Without a handle on it, stopping can only turn the
   * volume down — and the notes are still there, waiting, when the volume comes back up.
   */
  private voices = new Set<OscillatorNode>();
  /**
   * Incremented on every start and stop.
   *
   * `start` is async because playing a file is, and a stop can land while it is still
   * resolving. Comparing the run a call began in against the current one is how a
   * superseded start knows not to finish.
   */
  private run = 0;

  get playing(): boolean {
    return this.on;
  }

  /** Must be called from a click, or the browser will refuse. */
  async start(useFile = false): Promise<void> {
    if (this.on) return;
    this.on = true;
    const run = ++this.run;

    if (useFile && (await this.startFile())) {
      // Stopped while `play()` was resolving: honour the stop, not the stale start.
      if (run !== this.run) this.element?.pause();
      return;
    }
    if (run !== this.run) return;
    this.startSynth();
  }

  stop(): void {
    if (!this.on) return;
    this.on = false;
    this.run += 1;

    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    this.element?.pause();

    if (this.master && this.ctx) {
      const now = this.ctx.currentTime;
      // Ramp from the value it actually holds right now. Cancelling alone leaves the gain
      // wherever the last scheduled ramp put it, and the fade then starts from the wrong
      // place — audible as a jump.
      this.master.gain.cancelScheduledValues(now);
      this.master.gain.setValueAtTime(this.master.gain.value, now);
      // Fade rather than cut; a hard stop on a running oscillator clicks.
      this.master.gain.linearRampToValueAtTime(0.0001, now + FADE);
      // Silence is not enough. Notes already queued keep their own envelopes and would come
      // back the moment the master gain is raised again — layered against whatever the next
      // start schedules, one more copy per toggle. Stop them for real.
      this.silence(now + FADE + 0.02);
    }

    // The next start begins a new loop from the audio clock, not from wherever this one
    // had got to.
    this.nextLoopAt = 0;
  }

  /** End every queued note at `at`, and stop tracking them. */
  private silence(at: number): void {
    for (const osc of this.voices) {
      // Already past its own stop time; rescheduling an ended node throws.
      try {
        osc.stop(at);
      } catch {
        /* already finished */
      }
    }
    this.voices.clear();
  }

  /** Queue a note and keep a handle on it until it has actually played out. */
  private voice(osc: OscillatorNode, at: number, until: number): void {
    osc.start(at);
    osc.stop(until);
    this.voices.add(osc);
    osc.onended = () => this.voices.delete(osc);
  }

  async toggle(useFile = false): Promise<boolean> {
    if (this.on) this.stop();
    else await this.start(useFile);
    return this.on;
  }

  /** A licensed track, when the server has told us one is there. */
  private async startFile(): Promise<boolean> {
    const el = this.element ?? new Audio("/theme.mp3");
    el.loop = true;
    el.volume = 0.5;
    this.element = el;
    try {
      await el.play();
      return true;
    } catch (error) {
      // A `pause()` landing mid-`play()` rejects with AbortError. That is this class racing
      // with itself, not a missing file — and treating it as "no track" would start the
      // synthesised waltz on top of the one that is already playing.
      if (error instanceof DOMException && error.name === "AbortError") return true;
      return false;
    }
  }

  private startSynth(): void {
    const ctx = this.ctx ?? new AudioContext();
    this.ctx = ctx;
    void ctx.resume();

    if (!this.master) {
      this.master = ctx.createGain();
      this.master.connect(ctx.destination);
    }
    this.master.gain.cancelScheduledValues(ctx.currentTime);
    this.master.gain.setValueAtTime(0.0001, ctx.currentTime);
    this.master.gain.setTargetAtTime(0.34, ctx.currentTime, 0.6);

    this.nextLoopAt = ctx.currentTime + 0.1;
    this.schedule();
    // Look ahead rather than fire per note: an interval is far too coarse for music,
    // but it is plenty for topping up a queue the audio clock is playing from.
    this.timer = window.setInterval(() => this.schedule(), 250);
  }

  private schedule(): void {
    const ctx = this.ctx;
    if (!ctx || !this.on) return;
    while (this.nextLoopAt < ctx.currentTime + LOOKAHEAD) {
      this.scheduleLoop(this.nextLoopAt);
      this.nextLoopAt += LOOP;
    }
  }

  private scheduleLoop(start: number): void {
    let at = start;
    for (const [semitone, beats] of MELODY) {
      if (semitone !== null) this.box(note(semitone), at, beats * BEAT);
      at += beats * BEAT;
    }

    for (let bar = 0; bar < BARS; bar++) {
      const barAt = start + bar * 3 * BEAT;
      this.drone(note(BASS[bar]!), barAt, 3 * BEAT);
      // A clock on the downbeat. The game is always counting.
      this.tick(barAt);
    }
  }

  /** A struck music-box tine: bright, no sustain, a little detuned against itself. */
  private box(freq: number, at: number, dur: number): void {
    const ctx = this.ctx!;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.22, at + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + Math.max(dur, 0.35));
    gain.connect(this.master!);

    for (const [ratio, level, detune] of [
      [1, 1, 0],
      [2, 0.3, 4],
      [3.01, 0.12, -6],
    ] as const) {
      const osc = ctx.createOscillator();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(freq * ratio, at);
      osc.detune.setValueAtTime(detune, at);
      const partial = ctx.createGain();
      partial.gain.setValueAtTime(level, at);
      osc.connect(partial).connect(gain);
      this.voice(osc, at, at + Math.max(dur, 0.4) + 0.05);
    }
  }

  /** The floor under it: a filtered saw that opens slightly through the bar. */
  private drone(freq: number, at: number, dur: number): void {
    const ctx = this.ctx!;
    const osc = ctx.createOscillator();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(freq, at);

    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(160, at);
    filter.frequency.linearRampToValueAtTime(340, at + dur);
    filter.Q.setValueAtTime(7, at);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.13, at + 0.06);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);

    osc.connect(filter).connect(gain).connect(this.master!);
    this.voice(osc, at, at + dur + 0.05);
  }

  private tick(at: number): void {
    const ctx = this.ctx!;
    const osc = ctx.createOscillator();
    osc.type = "square";
    osc.frequency.setValueAtTime(2100, at);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.03, at);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.03);
    osc.connect(gain).connect(this.master!);
    this.voice(osc, at, at + 0.05);
  }
}

let shared: Theme | null = null;

/** One theme for the page; a second AudioContext would play over the first. */
export function theme(): Theme {
  if (!shared) shared = new Theme();
  return shared;
}
