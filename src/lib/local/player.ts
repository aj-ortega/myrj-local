import { localApi, type Track } from "./types";

export type PlayerState = {
  track: Track | null; playing: boolean; position: number; duration: number;
  queue: Track[]; error: string; speaking: boolean;
};
type Deck = {
  audio: HTMLAudioElement; gain: GainNode; track: Track | null; session: string;
  listened: number; last: number; ready: Promise<unknown> | null; finalized: boolean;
};

/** A single transport clock, two streaming decks, separate music and speech buses. */
export class LocalPlayer {
  private context: AudioContext | null = null;
  private music: GainNode | null = null;
  private master: GainNode | null = null;
  private decks: Deck[] = [];
  private speech: HTMLAudioElement | null = null;
  private active = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private outgoing: { index: number; until: number } | null = null;
  private transitioning = false;
  private version = 0;
  private lastTick = performance.now();
  private lastReport = performance.now();
  private sequence = 0;
  private fade = 4;
  private duck = 0.25;
  private volume = 0.8;
  state: PlayerState = { track: null, playing: false, position: 0, duration: 0, queue: [], error: "", speaking: false };
  onState: (value: PlayerState) => void = () => {};
  onTrack: (track: Track, next: Track | undefined, sequence: number) => void = () => {};

  configure(fade: number, duck: number) { this.fade = fade; this.duck = duck; }
  private emit() { this.onState({ ...this.state, queue: [...this.state.queue] }); }
  private async init() {
    if (!this.context) {
      this.context = new AudioContext();
      this.master = this.context.createGain();
      this.master.gain.value = this.volume;
      this.master.connect(this.context.destination);
      this.music = this.context.createGain();
      this.music.connect(this.master);
      this.decks = [0, 1].map((index) => {
        const audio = new Audio();
        audio.preload = "auto";
        const gain = this.context!.createGain();
        gain.gain.value = 0;
        this.context!.createMediaElementSource(audio).connect(gain);
        gain.connect(this.music!);
        const deck: Deck = { audio, gain, track: null, session: "", listened: 0, last: 0, ready: null, finalized: true };
        audio.addEventListener("seeked", () => { deck.last = audio.currentTime; });
        audio.addEventListener("ended", () => {
          if (index === this.active && !this.transitioning) void this.advance(false);
        });
        audio.addEventListener("error", () => {
          if (index === this.active && deck.track) {
            this.state.error = "No se pudo reproducir este archivo. Comprueba su formato o pasa al siguiente.";
            this.state.playing = false;
            this.emit();
          }
        });
        return deck;
      });
      this.speech = new Audio();
      this.context.createMediaElementSource(this.speech).connect(this.master);
      this.speech.addEventListener("ended", () => this.endSpeech());
      this.speech.addEventListener("error", () => this.endSpeech());
      this.timer = setInterval(() => this.tick(), 250);
    }
    await this.context.resume();
  }

  setVolume(volume: number) {
    this.volume = volume;
    if (this.context && this.master) this.master.gain.setTargetAtTime(volume, this.context.currentTime, 0.05);
  }
  setQueue(queue: Track[]) {
    this.state.queue = [...queue];
    void localApi("/queue", { track_ids: queue.map((t) => t.id) }, "PUT").catch(() => {});
    this.emit();
  }
  private ramp(gain: GainNode, value: number, seconds: number) {
    const now = this.context!.currentTime;
    gain.gain.cancelAndHoldAtTime(now);
    gain.gain.linearRampToValueAtTime(value, now + seconds);
  }
  async play(track: Track, rest?: Track[]) {
    const version = ++this.version;
    await this.init();
    if (version !== this.version) return;
    if (rest) this.setQueue(rest);
    this.endSpeech();
    if (this.outgoing) this.finishDeck(this.outgoing.index, false);
    this.outgoing = null;
    this.finishDeck(this.active, true);
    this.transitioning = false;
    await this.startDeck(this.active, track, 0, version);
  }
  private async startDeck(index: number, track: Track, fade: number, version: number) {
    const deck = this.decks[index];
    deck.audio.pause();
    deck.audio.src = `/api/local/library/tracks/${track.id}/audio`;
    deck.audio.load();
    deck.track = track;
    deck.last = 0;
    deck.listened = 0;
    deck.session = "";
    deck.finalized = true;
    deck.gain.gain.cancelScheduledValues(this.context!.currentTime);
    deck.gain.gain.setValueAtTime(fade ? 0 : 1, this.context!.currentTime);
    try {
      await deck.audio.play();
      if (version !== this.version) { deck.audio.pause(); return false; }
      deck.session = crypto.randomUUID();
      deck.finalized = false;
      deck.ready = localApi("/plays", { id: deck.session, track_id: track.id }).catch(() => {});
      if (fade) this.ramp(deck.gain, 1, fade);
      this.active = index;
      this.state = { ...this.state, track, playing: true, position: 0, duration: track.duration, error: "" };
      this.sequence++;
      this.onTrack(track, this.state.queue[0], this.sequence);
      this.emit();
      return true;
    } catch {
      this.state.error = "No se pudo iniciar el audio. Pulsa reproducir o comprueba el archivo.";
      this.emit();
      return false;
    }
  }
  async toggle() {
    if (!this.context || !this.state.track) return;
    if (this.decks[this.active].audio.ended) { await this.play(this.state.track); return; }
    if (this.state.playing) {
      ++this.version;
      this.transitioning = false;
      for (const deck of this.decks) deck.audio.pause();
      this.state.position = this.decks[this.active].audio.currentTime;
      this.speech?.pause();
      await this.context.suspend();
      this.state.playing = false;
    } else {
      await this.context.resume();
      try {
        await this.decks[this.active].audio.play();
        if (this.outgoing) await this.decks[this.outgoing.index].audio.play();
        if (this.state.speaking) await this.speech?.play();
        this.state.playing = true;
      } catch { this.state.error = "El navegador bloqueó la reproducción. Pulsa reproducir de nuevo."; }
    }
    this.lastTick = performance.now();
    this.emit();
  }
  seek(seconds: number) {
    const deck = this.decks[this.active];
    if (!deck?.track) return;
    if (this.outgoing) this.finishDeck(this.outgoing.index, false);
    this.outgoing = null;
    deck.audio.currentTime = seconds;
    deck.last = seconds;
    this.ramp(deck.gain, 1, 0.05);
  }
  async next() { await this.advance(true); }
  private async advance(skipped: boolean) {
    if (this.transitioning || !this.context) return;
    const next = this.state.queue[0];
    const old = this.active;
    if (!next) {
      this.finishDeck(old, skipped);
      this.state.playing = false;
      this.emit();
      return;
    }
    this.transitioning = true;
    const version = ++this.version;
    this.setQueue(this.state.queue.slice(1));
    if (this.outgoing) this.finishDeck(this.outgoing.index, false);
    const remaining = this.decks[old].audio.duration - this.decks[old].audio.currentTime;
    const fade = !skipped && Number.isFinite(remaining) ? Math.max(0, Math.min(this.fade, remaining)) : 0;
    const ok = await this.startDeck(1 - old, next, fade, version);
    if (version !== this.version) return;
    if (ok) {
      if (fade > 0) {
        this.ramp(this.decks[old].gain, 0, fade);
        this.outgoing = { index: old, until: this.context.currentTime + fade };
      } else this.finishDeck(old, skipped);
    }
    this.transitioning = false;
  }
  private report(deck: Deck, skipped = false, finished = false) {
    if (!deck.session) return;
    const session = deck.session;
    const body = { listened: deck.listened, skipped, finished };
    void (deck.ready ?? Promise.resolve()).then(() =>
      fetch(`/api/local/plays/${session}`, { method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify(body), keepalive: true })).catch(() => {});
  }
  private finishDeck(index: number, skipped: boolean) {
    const deck = this.decks[index];
    if (!deck) return;
    this.measure(deck, (performance.now() - this.lastTick) / 1000);
    deck.audio.pause();
    if (!deck.finalized) {
      this.report(deck, skipped, true);
      deck.finalized = true;
    }
  }
  private measure(deck: Deck, wall: number) {
    const delta = deck.audio.currentTime - deck.last;
    if (!deck.finalized && !deck.audio.seeking && delta > 0 && delta <= Math.max(0.5, wall * 1.5))
      deck.listened += delta;
    deck.last = deck.audio.currentTime;
  }
  private tick() {
    const now = performance.now();
    const wall = (now - this.lastTick) / 1000;
    for (const deck of this.decks) this.measure(deck, wall);
    this.lastTick = now;
    if (this.outgoing && this.context!.currentTime >= this.outgoing.until) {
      this.finishDeck(this.outgoing.index, false);
      this.outgoing = null;
    }
    if (now - this.lastReport > 10_000) {
      for (const deck of this.decks) if (!deck.finalized) this.report(deck);
      this.lastReport = now;
    }
    const deck = this.decks[this.active];
    if (deck?.track) {
      this.state.position = deck.audio.currentTime;
      this.state.duration = Number.isFinite(deck.audio.duration) ? deck.audio.duration : deck.track.duration;
      const remaining = this.state.duration - this.state.position;
      if (this.state.playing && this.state.queue.length && remaining > 0 && remaining <= this.fade &&
          !this.transitioning && !this.outgoing) void this.advance(false);
    }
    this.emit();
  }
  async speak(url: string) {
    await this.init();
    this.speech!.pause();
    this.speech!.src = url;
    this.state.speaking = true;
    this.ramp(this.music!, this.duck, 0.3);
    try { await this.speech!.play(); }
    catch { this.endSpeech(); this.state.error = "No se pudo reproducir la intervención."; }
    this.emit();
  }
  endSpeech() {
    this.speech?.pause();
    if (this.music && this.context) this.ramp(this.music, 1, 0.6);
    this.state.speaking = false;
    this.emit();
  }
  dispose() {
    ++this.version;
    if (this.timer) clearInterval(this.timer);
    this.decks.forEach((_, index) => this.finishDeck(index, false));
    this.speech?.pause();
    if (this.context && this.context.state !== "closed") void this.context.close().catch(() => {});
    this.context = null;
    this.decks = [];
    this.timer = null;
  }
}
