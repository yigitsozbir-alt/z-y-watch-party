import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DebugLog, type DebugMessage } from "../../src/lib/debug/measure";
import { youtubeFactory, type YTNamespace, type YTPlayer } from "../../src/lib/media/adapters/youtube";
import { PS, SyncEngine, type EngineOptions, type PlaybackState } from "../../src/lib/sync/engine";

/**
 * The default mode (P4), ?p4=0 and ?debug=1, pinned: two phones in pseudo-random sessions, from the
 * page's calls down to the IFrame API's, and everything they said, showed and measured on the way.
 * The digests were made with the engine, the adapter and the debug log of commit 2a14be6, before
 * revision 4 of ?sync=v2. What the prototype changes must leave every one of them as it is; only a
 * change that is meant for the default mode may replace them (ZY_GOLDEN=1 prints the new ones).
 */
const GOLDEN: Record<string, string> = {
  "p4": "02b17eb92e1675e6f73f26cbf07199a025d061db1b16dd7071200cf875abfe60",
  "p4 debug": "b0944c63a82f8c9ad46d040ff68f8d05f36545c5ea2df966c080e527ce76bf69",
  "p4=0": "9ae619c9118cabe4a3b3cdeddd9f58eaa42be5e18ef27b449530fa0c708afc9b",
  "p4=0 debug": "af48e28f4eb383ad0e38bf1081b5e32df83490a762ef38d3aab62d1f366912bc",
};

const VIDS = ["dQw4w9WgXcQ", "9bZkp7q19f0"];
const EPOCH = 1_700_000_000_000;
/** of every video (s) */
const LENGTH = 600;
const SESSIONS = Number(process.env.ZY_SESSIONS ?? 60);

function rng(seed: number) {
  let s = (seed * 2_654_435_761) >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 2 ** 32;
  };
}

/** one clock; what is due at the same time runs in the order it was asked for */
function world() {
  const clock = { now: EPOCH };
  const timers: { at: number; n: number; fn: () => void }[] = [];
  let n = 0;
  const later = (fn: () => void, ms: number) => {
    const t = { at: clock.now + Math.max(0, ms), n: n++, fn };
    timers.push(t);
    return () => {
      const i = timers.indexOf(t);
      if (i >= 0) timers.splice(i, 1);
    };
  };
  const pass = (ms: number) => {
    const end = clock.now + ms;
    for (;;) {
      let first = -1;
      for (let i = 0; i < timers.length; i++)
        if (timers[i].at <= end && (first < 0 || timers[i].at < timers[first].at || (timers[i].at === timers[first].at && timers[i].n < timers[first].n))) first = i;
      if (first < 0) break;
      const [next] = timers.splice(first, 1);
      clock.now = next.at;
      next.fn();
    }
    clock.now = end;
  };
  return { clock, later, pass };
}
type World = ReturnType<typeof world>;

/**
 * YouTube's player as the page sees it: slow first loads, resumes and seeks, refused starts, stale answers after a
 * cue, no time at all before the first picture (some players), first loads that come up at a place of their own (some
 * players), the video's end. `more`: whatever else it is called with, so that nothing new goes on to YouTube unseen
 */
class Player implements YTPlayer {
  st: number = PS.UNSTARTED;
  refuse = false;
  private id: string | null;
  private base = 0;
  private since = 0;
  private fresh = true;
  private loading = false;
  private run = 0;
  private old: { st: number; t: number | undefined; until: number } | null = null;
  /** gives no time until a video has played */
  private readonly mute: boolean;
  /** where every video comes up first, whatever was asked for (s) */
  private readonly own: number | null;
  /** a first load that was given a place looks like a refused start (UNSTARTED) meanwhile, or shows that it loads */
  private readonly shows: boolean;
  constructor(
    private readonly w: World,
    private readonly rnd: () => number,
    private readonly say: (what: string, ...x: unknown[]) => void,
    private readonly events: { onStateChange?: (e: { data: number; target: YTPlayer }) => void },
    id: string | undefined,
  ) {
    this.id = id ?? null;
    if (id) this.st = PS.CUED;
    this.mute = rnd() < 0.25;
    this.own = rnd() < 0.2 ? rnd() * 500 : null;
    this.shows = rnd() < 0.3;
  }
  private real() {
    return this.st === PS.PLAYING ? Math.min(LENGTH, this.base + (this.w.clock.now - this.since) / 1000) : this.base;
  }
  private set(st: number) {
    if (st === this.st) return;
    this.base = this.real();
    this.since = this.w.clock.now;
    this.st = st;
    if (st === PS.PLAYING)
      this.after((LENGTH - this.base) * 1000, () => {
        reached.ends++;
        this.set(PS.ENDED);
      });
    this.events.onStateChange?.({ data: st, target: this });
  }
  private after(ms: number, fn: () => void) {
    const run = this.run;
    this.w.later(() => run === this.run && fn(), ms);
  }
  private open(plain: boolean) {
    this.run++;
    this.loading = true;
    this.old = null;
    this.set(PS.UNSTARTED);
    this.set(PS.BUFFERING);
    if (!plain && !this.shows) this.set(PS.UNSTARTED);
    if (this.refuse)
      return this.after(300, () => {
        this.loading = false;
        this.set(PS.UNSTARTED);
      });
    this.after(500 + this.rnd() * 3000, () => {
      this.loading = this.fresh = false;
      if (this.own !== null) {
        reached.elsewhere++;
        this.base = this.own;
      }
      this.set(PS.PLAYING);
    });
  }
  private put(a: { videoId: string; startSeconds?: number }) {
    this.old = { st: this.getPlayerState(), t: this.getCurrentTime(), until: this.w.clock.now + this.rnd() * 250 };
    this.run++;
    this.loading = false;
    this.fresh = true;
    this.id = a.videoId;
    this.base = a.startSeconds ?? 0;
    this.st = PS.CUED;
  }
  loadVideoById(a: { videoId: string; startSeconds?: number }, ...more: unknown[]) {
    this.say("loadVideoById", a, ...more);
    this.put(a);
    this.open(true);
  }
  cueVideoById(a: { videoId: string; startSeconds?: number }, ...more: unknown[]) {
    this.say("cueVideoById", a, ...more);
    this.put(a);
  }
  playVideo(...more: unknown[]) {
    this.say("playVideo", ...more);
    if (this.loading || this.st === PS.PLAYING || this.st === PS.BUFFERING) return;
    if (this.fresh) return this.open(true);
    this.run++;
    if (this.refuse) return;
    this.set(PS.BUFFERING);
    this.after(100 + this.rnd() * 800, () => this.set(PS.PLAYING));
  }
  pauseVideo(...more: unknown[]) {
    this.say("pauseVideo", ...more);
    this.stop();
  }
  stop() {
    this.run++;
    if (this.loading) {
      this.loading = false;
      this.set(PS.UNSTARTED);
    } else if (this.st === PS.PLAYING || this.st === PS.BUFFERING) this.set(PS.PAUSED);
  }
  /** the user presses play on YouTube's own controls (which no browser refuses) */
  press() {
    this.refuse = false;
    if (this.loading || this.st === PS.PLAYING || this.st === PS.BUFFERING) return;
    if (this.fresh) return this.open(true);
    this.run++;
    this.set(PS.BUFFERING);
    this.after(100 + this.rnd() * 800, () => this.set(PS.PLAYING));
  }
  seekTo(t: number, ahead: boolean, ...more: unknown[]) {
    this.say("seekTo", t, ahead, ...more);
    this.move(t);
  }
  move(t: number) {
    if (this.fresh) {
      this.base = t;
      return this.open(false);
    }
    if (this.st !== PS.PLAYING && this.st !== PS.BUFFERING) {
      this.base = t;
      return;
    }
    this.run++;
    this.set(PS.BUFFERING);
    this.base = t;
    this.after(50 + this.rnd() * 700, () => this.set(PS.PLAYING));
  }
  getCurrentTime() {
    const t = this.old && this.w.clock.now < this.old.until ? this.old.t : this.mute && this.fresh ? undefined : this.real();
    if (t === undefined) reached.noTime++;
    return t as number;
  }
  getDuration() {
    return this.id ? LENGTH : 0;
  }
  getPlayerState() {
    return this.old && this.w.clock.now < this.old.until ? this.old.st : this.st;
  }
  getVideoData() {
    return { title: "Bir video", video_id: this.id ?? "" };
  }
  destroy() {}
}

/** what the sessions went through, so that a digest of nothing much cannot pass for a proof */
const reached = { plays: 0, coldAtZero: 0, retries: 0, taps: 0, corrections: 0, scrubs: 0, pauses: 0, videos: 0, returns: 0, rows: 0, ends: 0, ahead: 0, noTime: 0, elsewhere: 0, presses: 0, stalls: 0 };

function session(seed: number, mode: { startComp: boolean; debug: boolean }): string {
  const rnd = rng(seed);
  const w = world();
  const lines: string[] = [];
  const phone = (key: string, slot: string) => {
    const say = (what: string, ...x: unknown[]) => lines.push(JSON.stringify([w.clock.now - EPOCH, key, what, ...x]));
    let n = 0;
    const page = { hidden: false };
    const wire: { other: { engine: SyncEngine; debug: DebugLog | null } | null } = { other: null };
    const net = () => 30 + rnd() * 200;
    const mono = () => w.clock.now - EPOCH + 10_000;
    let probe: () => ReturnType<SyncEngine["debugInfo"]> | null = () => null;
    const debug = mode.debug
      ? new DebugLog({
          device: `dev-${key}`,
          slot,
          newId: () => `${key}-p${++n}`,
          send: (m: DebugMessage) => {
            say("debug", m);
            w.later(() => wire.other?.debug?.onMessage(JSON.parse(JSON.stringify(m))), net());
          },
          mono,
          wall: () => w.clock.now,
          srv: () => w.clock.now,
          probe: () => probe(),
          tab: `tab${key}`,
          build: "abc1234",
        })
      : null;
    let asked = false;
    const engine = new SyncEngine({
      device: `dev-${key}`,
      slot,
      now: () => w.clock.now,
      mono,
      newId: () => `${key}-${++n}`,
      schedule: w.later,
      hidden: () => page.hidden,
      publish: (s: PlaybackState) => {
        say("publish", s);
        w.later(() => wire.other?.engine.applyRemote(JSON.parse(JSON.stringify(s)), "broadcast"), net());
      },
      announce: (s: PlaybackState) => say("announce", s),
      onChange: (s) => {
        say("change", s);
        if (s.needsTap && !asked) reached.taps++;
        asked = s.needsTap;
      },
      ...(mode.startComp ? {} : { startComp: false }), // as the page does: the default names no option
      ...(debug ? { trace: debug.onTrace } : {}),
    } as EngineOptions);
    probe = () => engine.debugInfo();
    let yt!: Player;
    const YT = {
      PlayerState: PS,
      Player: function (this: unknown, _el: unknown, opts: { videoId?: string; events?: Record<string, unknown> }) {
        say("new YT.Player", { ...opts, events: Object.keys(opts.events ?? {}) });
        yt = new Player(w, rnd, say, opts.events ?? {}, opts.videoId);
        w.later(() => (opts.events as { onReady?: (e: unknown) => void }).onReady?.({ target: yt }), 100);
        return yt;
      },
    } as unknown as YTNamespace;
    const host = { ownerDocument: { createElement: () => ({}) }, replaceChildren: () => {} } as unknown as HTMLElement;
    const mount = () => {
      const s = engine.shared;
      const adapter = youtubeFactory(YT).create(host, s?.videoId ? { kind: "youtube", id: s.videoId } : null, {
        onReady: () => engine.attach(adapter),
        onStateChange: (st) => engine.onPlayerState(st),
        onError: () => {},
      });
    };
    const tick = () => {
      const c = engine.snapshot().corrections;
      const calls = lines.length;
      engine.tick();
      reached.corrections += engine.snapshot().corrections - c;
      if (lines.slice(calls).some((l) => l.includes('"playVideo"'))) reached.retries++;
      w.later(tick, 250);
    };
    w.later(tick, rnd() * 250);
    if (debug) {
      const ping = () => {
        debug.ping();
        w.later(ping, 2000);
      };
      w.later(ping, rnd() * 2000);
    }
    return { engine, debug, page, wire, mount, say, player: () => yt };
  };
  const a = phone("a", "yigit");
  const b = phone("b", "zumra");
  a.wire.other = b;
  b.wire.other = a;
  const first: PlaybackState = { videoId: VIDS[0], playing: false, pos: rnd() < 0.5 ? 0 : 40, at: EPOCH - 1000, eventId: "first", by: "zumra", device: "dev-x" };
  for (const p of [a, b]) {
    p.engine.applyRemote({ ...first }, "db");
    p.mount();
  }
  w.pass(1500);
  const place = () => (rnd() < 0.3 ? 0 : rnd() < 0.1 ? LENGTH - 0.1 : rnd() * 500);
  for (let i = 0; i < 25; i++) {
    const p = rnd() < 0.6 ? a : b;
    const what = Math.floor(rnd() * 14);
    if (what <= 2) {
      const s = p.engine.shared!;
      if (s.pos === 0 && !s.playing && p.player().getPlayerState() === PS.CUED) reached.coldAtZero++;
      reached.plays++;
      p.engine.play();
    } else if (what === 3) p.engine.pause();
    else if (what === 4) p.engine.seekTo(place());
    else if (what === 5) p.engine.seekTo(p.engine.mediaTime().t + 10);
    else if (what === 6) {
      reached.videos++;
      p.engine.load(VIDS[Math.floor(rnd() * 2)], rnd() < 0.6 ? 0 : place());
    } else if (what === 7) {
      const n = lines.length;
      // YouTube's own bar: somewhere else, a few seconds away, or a little and then about as far as makes a scrub
      const by = (d: number) => p.player().move(Math.max(0, (p.player().getCurrentTime() ?? 0) + d));
      const how = rnd();
      if (how < 0.35) p.player().move(place());
      else if (how < 0.65) by((rnd() - 0.5) * 6);
      else {
        const way = rnd() < 0.5 ? -1 : 1;
        by(way * (0.3 + rnd() * 0.6));
        w.pass(900);
        by(way * (1.1 + rnd() * 0.4));
      }
      w.pass(600);
      if (lines.slice(n).some((l) => l.includes(`"${p === a ? "a" : "b"}","publish"`))) reached.scrubs++;
    } else if (what === 8) {
      reached.pauses++;
      p.player().stop(); // YouTube's own pause
    } else if (what === 9) {
      reached.returns++;
      p.page.hidden = true;
      p.engine.onHidden();
      if (rnd() < 0.5) p.player().stop();
      w.pass(rnd() * 5000);
      if (rnd() < 0.6 && p.player().getPlayerState() === PS.PLAYING) {
        reached.stalls++;
        p.player().move(Math.max(0, (p.player().getCurrentTime() ?? 0) - rnd() * 3)); // it stands still as the page comes back
      }
      p.page.hidden = false;
      p.engine.resync();
    } else if (what === 10) p.player().refuse = !p.player().refuse;
    else if (what === 11) {
      // a play from a phone in ?debug=1&sync=v2, of the last revision or this one: its room starts later than the message comes
      reached.ahead++;
      const lead = 200 + rnd() * 1100;
      const pos = p.engine.shared!.pos;
      const start = { ver: rnd() < 0.5 ? 3 : 4, kind: "cold" as const, lead, learned: rnd() < 0.5 };
      const s: PlaybackState = { videoId: p.engine.shared!.videoId, playing: true, pos, at: w.clock.now + lead, eventId: `v-${i}`, by: "zumra", device: "dev-v", start };
      for (const q of [a, b]) w.later(() => q.engine.applyRemote(structuredClone(s), "broadcast"), 30 + rnd() * 200);
    } else if (what === 12) {
      p.player().refuse = false;
      p.engine.unlock();
    } else {
      const n = lines.length;
      p.player().press();
      w.pass(1500);
      if (lines.slice(n).some((l) => l.includes(`"${p === a ? "a" : "b"}","publish"`))) reached.presses++;
    }
    w.pass([30, 400, 1500, 3000, 7000][Math.floor(rnd() * 5)]);
  }
  w.pass(5000);
  for (const p of [a, b]) {
    p.say("end", p.engine.shared, p.engine.snapshot(), p.engine.mediaTime(), p.engine.debugInfo());
    // the browser's name is Node's own here
    if (p.debug) p.say("json", { ...p.debug.toJSON(), userAgent: "" }, p.debug.getSnapshot());
    reached.rows += p.debug?.getSnapshot().rows.length ?? 0;
  }
  return lines.join("\n");
}

describe("the default mode, pinned", () => {
  beforeAll(() => void vi.stubGlobal("window", { location: { origin: "https://zy.example" } }));
  afterAll(() => void vi.unstubAllGlobals());

  it.each(Object.keys(GOLDEN))("%s: every command, message, notice and measurement as before revision 4", (name) => {
    const hash = createHash("sha256");
    for (let seed = 1; seed <= SESSIONS; seed++) hash.update(session(seed, { startComp: !name.startsWith("p4=0"), debug: name.includes("debug") }) + "\n\n");
    const digest = hash.digest("hex");
    if (process.env.ZY_GOLDEN) console.log(`GOLDEN "${name}": "${digest}",`);
    else expect(digest).toBe(GOLDEN[name]);
  });

  it("the sessions went through what they are meant to hold still", () => {
    if (process.env.ZY_GOLDEN) console.log("REACHED", JSON.stringify(reached));
    for (const [what, n] of Object.entries(reached)) expect(n, what).toBeGreaterThan(40);
  });
});
