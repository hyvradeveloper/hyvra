// Everything audible is synthesised: wind through feathers, a slow chord pad that changes key with each act,
// soft hover chimes and the eagle's call. Nothing is downloaded.
type Act = 'day' | 'gold' | 'night' | 'aurora';
const CHORDS: Record<Act, number[]> = {
  day: [146.83, 220.0, 329.63, 369.99, 554.37], // D maj9
  gold: [123.47, 185.0, 293.66, 329.63, 440.0], // B m11
  night: [98.0, 146.83, 246.94, 277.18, 369.99], // G maj7#11
  aurora: [82.41, 164.81, 246.94, 293.66, 369.99], // E m9
};
const PENTA = [1174.66, 1318.51, 1479.98, 1760, 1975.53, 2349.32];

class Sound {
  ctx: AudioContext | null = null;
  private master!: GainNode;
  private windGain!: GainNode;
  private windFilter!: BiquadFilterNode;
  private padGain!: GainNode;
  private oscs: OscillatorNode[] = [];
  private act: Act = 'day';
  on = false;

  start() {
    if (this.ctx) return;
    const Ctx = window.AudioContext || (window as unknown as {webkitAudioContext: typeof AudioContext}).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    this.ctx = ctx;
    this.master = ctx.createGain();
    this.master.gain.value = 0;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -18;
    this.master.connect(comp).connect(ctx.destination);

    // wind: looping pink-ish noise through a wandering band-pass
    const len = ctx.sampleRate * 4;
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = buf.getChannelData(0);
    let b0 = 0, b1 = 0, b2 = 0;
    for (let i = 0; i < len; i++) {
      const w = Math.random() * 2 - 1;
      b0 = 0.997 * b0 + w * 0.029;
      b1 = 0.985 * b1 + w * 0.032;
      b2 = 0.95 * b2 + w * 0.048;
      d[i] = (b0 + b1 + b2) * 0.6;
    }
    const noise = ctx.createBufferSource();
    noise.buffer = buf;
    noise.loop = true;
    this.windFilter = ctx.createBiquadFilter();
    this.windFilter.type = 'bandpass';
    this.windFilter.frequency.value = 520;
    this.windFilter.Q.value = 0.7;
    this.windGain = ctx.createGain();
    this.windGain.gain.value = 0.22;
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 0.07;
    const lfoAmt = ctx.createGain();
    lfoAmt.gain.value = 260;
    lfo.connect(lfoAmt).connect(this.windFilter.frequency);
    noise.connect(this.windFilter).connect(this.windGain).connect(this.master);
    noise.start();
    lfo.start();

    // pad
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 1400;
    this.padGain = ctx.createGain();
    this.padGain.gain.value = 0.045;
    lp.connect(this.padGain).connect(this.master);
    CHORDS.day.forEach((f, i) => {
      const o = ctx.createOscillator();
      o.type = i % 2 ? 'sine' : 'triangle';
      o.frequency.value = f;
      o.detune.value = (i - 2) * 4;
      const g = ctx.createGain();
      g.gain.value = 0.5 / (1 + i * 0.4);
      const trem = ctx.createOscillator();
      trem.frequency.value = 0.05 + i * 0.023;
      const ta = ctx.createGain();
      ta.gain.value = 0.25 / (1 + i * 0.4);
      trem.connect(ta).connect(g.gain);
      o.connect(g).connect(lp);
      o.start();
      trem.start();
      this.oscs.push(o);
    });
  }

  setOn(on: boolean) {
    this.on = on;
    if (!this.ctx) return;
    if (on && this.ctx.state === 'suspended') this.ctx.resume();
    this.master.gain.setTargetAtTime(on ? 0.75 : 0, this.ctx.currentTime, 0.4);
  }

  setAct(act: Act) {
    if (!this.ctx || act === this.act) return;
    this.act = act;
    const now = this.ctx.currentTime;
    CHORDS[act].forEach((f, i) => this.oscs[i]?.frequency.setTargetAtTime(f, now, 1.8));
    this.padGain.gain.setTargetAtTime(act === 'night' ? 0.06 : act === 'aurora' ? 0.07 : 0.045, now, 2);
  }

  /** Scroll speed (timeline units / s) lifts the wind. */
  setSpeed(v: number) {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const k = Math.min(1, v / 1.2);
    this.windGain.gain.setTargetAtTime(0.16 + 0.5 * k, now, 0.25);
    this.windFilter.Q.setTargetAtTime(0.7 + 1.4 * k, now, 0.3);
  }

  hover() {
    if (!this.ctx || !this.on) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const o = ctx.createOscillator();
    o.type = 'sine';
    const f = PENTA[(Math.random() * PENTA.length) | 0];
    o.frequency.setValueAtTime(f, now);
    o.frequency.exponentialRampToValueAtTime(f * 0.995, now + 0.4);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, now);
    g.gain.linearRampToValueAtTime(0.05, now + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.6);
    o.connect(g).connect(this.master);
    o.start(now);
    o.stop(now + 0.7);
  }

  /** The eagle's call: two bright "kee" whistles, then a falling chitter. */
  cry() {
    if (!this.ctx || !this.on) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const note = (at: number, f0: number, f1: number, dur: number, vol: number) => {
      const o = ctx.createOscillator();
      o.type = 'sine';
      const mod = ctx.createOscillator();
      mod.frequency.value = 38;
      const ma = ctx.createGain();
      ma.gain.value = f0 * 0.035;
      mod.connect(ma).connect(o.frequency);
      o.frequency.setValueAtTime(f0, now + at);
      o.frequency.exponentialRampToValueAtTime(f1, now + at + dur);
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 900;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, now + at);
      g.gain.linearRampToValueAtTime(vol, now + at + 0.03);
      g.gain.exponentialRampToValueAtTime(0.0001, now + at + dur);
      o.connect(hp).connect(g).connect(this.master);
      o.start(now + at);
      mod.start(now + at);
      o.stop(now + at + dur + 0.05);
      mod.stop(now + at + dur + 0.05);
    };
    note(0, 2900, 2350, 0.32, 0.07);
    note(0.38, 3050, 2400, 0.36, 0.08);
    for (let i = 0; i < 5; i++) note(0.82 + i * 0.09, 2500 - i * 120, 2100 - i * 120, 0.08, 0.04 - i * 0.005);
  }
}

export const sound = new Sound();
export type {Act};
