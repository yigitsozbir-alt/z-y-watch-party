import { describe, expect, it } from "vitest";
import {
  DebugLog,
  debugSettings,
  parseDebugMessage,
  syncMismatch,
  type DebugMessage,
  type SyncIdentity,
} from "../../src/lib/debug/measure";
import {
  PS,
  SyncEngine,
  type EngineDebugInfo,
  type EngineOptions,
  type PlaybackState,
  type PlayerAdapter,
  type TraceEvent,
} from "../../src/lib/sync/engine";

/**
 * Like YouTube on a phone: a play buffers, then plays after `startMs`; a pause shows at once.
 * A seek on a paused player loads for `seekMs` (0: none); a play before that is done waits for the rest.
 * `late`: the page still reads the old position while that loads, as YouTube reports it.
 * A seek while playing buffers for `reseekMs` (0: it just moves).
 */
class AutoPlayer implements PlayerAdapter {
  st: number = PS.UNSTARTED;
  t = 0;
  id: string | null = null;
  log: string[] = [];
  /** when the position a paused seek went to is loaded (the world's clock) */
  private loadedAt = 0;
  private shown = 0;
  constructor(
    private readonly report: (st: number, ms: number) => void,
    private readonly startMs: number,
    public seekMs = 0,
    private readonly now: () => number = () => 0,
    private readonly late = false,
    private readonly reseekMs = 0,
  ) {}
  ready() {
    return true;
  }
  loadVideo(id: string, start: number, autoplay: boolean) {
    this.log.push(`load:${start.toFixed(2)}:${autoplay ? "auto" : "cue"}`);
    this.id = id;
    this.t = start;
  }
  play() {
    this.log.push("play");
    if (this.st === PS.PLAYING || this.st === PS.BUFFERING) return;
    this.report(PS.BUFFERING, 10);
    this.report(PS.PLAYING, this.startMs + Math.max(0, this.loadedAt - this.now()));
  }
  pause() {
    this.log.push("pause");
    if (this.st === PS.PLAYING || this.st === PS.BUFFERING) this.report(PS.PAUSED, 0);
  }
  seek(t: number) {
    this.log.push(`seek:${t.toFixed(2)}`);
    this.shown = this.currentTime();
    this.t = t;
    if (this.st === PS.PAUSED) this.loadedAt = this.now() + this.seekMs;
    if (this.st === PS.PLAYING && this.reseekMs) {
      this.report(PS.BUFFERING, 0);
      this.report(PS.PLAYING, this.reseekMs);
    }
  }
  currentTime() {
    return this.late && this.st === PS.PAUSED && this.now() < this.loadedAt ? this.shown : this.t;
  }
  duration() {
    return 600;
  }
  state() {
    return this.st;
  }
  videoId() {
    return this.id;
  }
}

const VID = "dQw4w9WgXcQ";
const EPOCH = 1_700_000_000_000;

interface PhoneOptions {
  /** the engine's options: syncV2, startComp */
  engine?: Partial<EngineOptions>;
  /** the build's commit, as NEXT_PUBLIC_ZY_BUILD gives it */
  build?: string;
  startMs?: number;
  /** R1: how long a seek on the paused player loads (ms) */
  seekMs?: number;
  /** R5: the page reads the old position until then */
  late?: boolean;
  /** R5: how long a seek while playing buffers (ms) */
  reseekMs?: number;
}

/** Phones on one server-synchronised clock (as in debug.test.ts), with the engine's options per phone. */
function world() {
  const clock = { wall: EPOCH };
  const timers: { at: number; fn: () => void }[] = [];
  const players: AutoPlayer[] = [];
  const engines: SyncEngine[] = [];
  let remoteIds = 0;
  const step = (ms: number) => {
    clock.wall += ms;
    for (const p of players) if (p.st === PS.PLAYING) p.t += ms / 1000;
  };
  const pass = (ms: number) => {
    const end = clock.wall + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > end) break;
      timers.shift();
      step(next.at - clock.wall);
      next.fn();
    }
    step(end - clock.wall);
  };
  const run = (ms: number) => {
    for (let i = 0; i < ms / 250; i++) {
      pass(250);
      engines.forEach((e) => e.tick());
    }
  };
  const later = (fn: () => void, ms: number) => timers.push({ at: clock.wall + ms, fn });

  const phone = (device: string, slot: string, opts: PhoneOptions = {}) => {
    const player = new AutoPlayer(
      (st, ms) => later(() => shows(st), ms),
      opts.startMs ?? 250,
      opts.seekMs ?? 0,
      () => clock.wall,
      opts.late,
      opts.reseekMs,
    );
    const events: TraceEvent[] = [];
    const sent: DebugMessage[] = [];
    const published: PlaybackState[] = [];
    /** R5: our own play again, with its measured start (as in useRoom: on the channel only, and only in v2) */
    const announced: PlaybackState[] = [];
    const wire: { debug: ((m: DebugMessage) => void) | null; state: ((s: PlaybackState) => void) | null } = { debug: null, state: null };
    const mono = () => clock.wall - EPOCH + 10_000;
    let ids = 0;
    let pings = 0;
    let probe: () => EngineDebugInfo | null = () => null;
    const debug = new DebugLog({
      device,
      slot,
      newId: () => `${device}-ping-${++pings}`,
      send: (m) => {
        sent.push(m);
        wire.debug?.(m);
      },
      mono,
      wall: () => clock.wall,
      srv: () => clock.wall,
      probe: () => probe(),
      tab: device.replace(/[^A-Za-z0-9]/g, ""),
      ...(opts.build !== undefined ? { build: opts.build } : {}),
    });
    const engine = new SyncEngine({
      device,
      slot,
      now: () => clock.wall,
      mono,
      newId: () => `${device}-${++ids}`,
      publish: (s) => {
        published.push(s);
        wire.state?.(s);
      },
      ...(opts.engine?.syncV2
        ? {
            announce: (s: PlaybackState) => {
              announced.push(s);
              wire.state?.(s);
            },
          }
        : {}),
      schedule: later,
      trace: (e) => {
        events.push(e);
        debug.onTrace(e);
      },
      ...opts.engine,
    });
    probe = () => engine.debugInfo();
    engine.attach(player);
    players.push(player);
    engines.push(engine);
    const shows = (st: number) => {
      player.st = st;
      engine.onPlayerState(st);
    };
    const forget = () => {
      events.length = 0;
      sent.length = 0;
      published.length = 0;
      announced.length = 0;
      player.log.length = 0;
    };
    return { device, engine, player, events, sent, published, announced, debug, shows, forget, wire };
  };

  const remote = (p: Partial<PlaybackState>): PlaybackState => ({
    videoId: VID,
    playing: false,
    pos: 0,
    at: clock.wall,
    eventId: `remote-${++remoteIds}`,
    by: "zumra",
    device: "dev-x",
    ...p,
  });

  return { clock, pass, run, phone, remote, later };
}

type World = ReturnType<typeof world>;
type Phone = ReturnType<World["phone"]>;

function pausedAt7(w: World, ph: Phone, from: PlaybackState) {
  ph.engine.applyRemote(from, "db");
  ph.shows(PS.PAUSED);
  w.run(3000);
  ph.forget();
}

/** Two phones on the room channel, with a delay each way (ms); messages are serialised. */
function link(w: World, a: Phone, b: Phone, ab: number, ba: number) {
  const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
  a.wire.debug = (m) => w.later(() => b.debug.onMessage(copy(m)), ab);
  b.wire.debug = (m) => w.later(() => a.debug.onMessage(copy(m)), ba);
  a.wire.state = (s) => w.later(() => b.engine.applyRemote(copy(s)), ab);
  b.wire.state = (s) => w.later(() => a.engine.applyRemote(copy(s)), ba);
}

/** both phones paused at 7 s on the same room state, linked 40 ms one way and 70 ms back */
function pair(a: PhoneOptions, b: PhoneOptions) {
  const w = world();
  const pa = w.phone("dev-a", "yigit", a);
  const pb = w.phone("dev-b", "zumra", b);
  const start = w.remote({ pos: 7, playing: false });
  pausedAt7(w, pa, start);
  pausedAt7(w, pb, start);
  link(w, pa, pb, 40, 70);
  return { w, a: pa, b: pb };
}

const pingBoth = (w: World, a: Phone, b: Phone, n = 2) => {
  for (let i = 0; i < n; i++) {
    a.debug.ping();
    w.run(1000);
    b.debug.ping();
    w.run(1000);
  }
};

const V2 = { engine: { syncV2: true } };

describe("?sync=v2 setting", () => {
  it("counts only together with ?debug=1, and only as exactly v2; the default outputs keep their shape", () => {
    expect(debugSettings("?debug=1&sync=v2")).toEqual({ debug: true, p4: true, sync: "v2" });
    expect(debugSettings("?sync=v2&debug=1&p4=0")).toEqual({ debug: true, p4: false, sync: "v2" });
    expect(debugSettings("?sync=v2")).toEqual({ debug: false, p4: true });
    expect(debugSettings("?debug=0&sync=v2")).toEqual({ debug: false, p4: true });
    expect(debugSettings("?debug=1&sync=V2")).toEqual({ debug: true, p4: true });
    expect(debugSettings("?debug=1&sync=v3")).toEqual({ debug: true, p4: true });
    expect(debugSettings("?debug=1&sync=")).toEqual({ debug: true, p4: true });
    expect(debugSettings("?debug=1")).toEqual({ debug: true, p4: true });
  });
});

describe("ping answers and messages in v2", () => {
  it("a v2 phone names its mode, revision and build; P4 is reported off", () => {
    const w = world();
    const a = w.phone("dev-a", "yigit", { ...V2, build: "abc1234" });
    a.debug.onMessage({ t: "ping", id: "q1", from: "dev-b" });
    // (the player is ready but has no video yet: pos as before)
    const pos = { vt: 0, st: PS.UNSTARTED, vid: null, ev: null, drift: null };
    expect(a.sent).toEqual([
      { t: "pong", id: "q1", to: "dev-b", tab: "deva", slot: "yigit", p4: false, sync: "v2", ver: 4, build: "abc1234", pos },
    ]);
    // a build that does not know its commit sends ""
    const b = w.phone("dev-c", "zumra", V2);
    b.debug.onMessage({ t: "ping", id: "q2", from: "dev-b" });
    expect(b.sent[0]).toMatchObject({ sync: "v2", ver: 4, build: "" });
  });

  it("a default phone answers exactly as before, whatever its build", () => {
    const w = world();
    const a = w.phone("dev-a", "yigit", { build: "abc1234" });
    a.debug.onMessage({ t: "ping", id: "q1", from: "dev-b" });
    const pos = { vt: 0, st: PS.UNSTARTED, vid: null, ev: null, drift: null };
    expect(a.sent).toEqual([{ t: "pong", id: "q1", to: "dev-b", tab: "deva", slot: "yigit", p4: true, pos }]);
  });

  it("validates the new fields: a wrong one rejects the whole message", () => {
    const good = { t: "pong", id: "q1", to: "dev-a", tab: "tabb", slot: "zumra", p4: false, sync: "v2", ver: 1, build: "abc1234" };
    expect(parseDebugMessage(good)).toEqual(good);
    expect(parseDebugMessage({ ...good, build: "" })).toEqual({ ...good, build: "" });
    expect(parseDebugMessage({ ...good, build: "v1.2_rc-3" })).toEqual({ ...good, build: "v1.2_rc-3" });
    for (const bad of [
      { ...good, sync: "" },
      { ...good, sync: "V2" },
      { ...good, sync: "v2<b>" },
      { ...good, sync: "x".repeat(9) },
      { ...good, sync: 2 },
      { ...good, ver: 1.5 },
      { ...good, ver: -1 },
      { ...good, ver: 1001 },
      { ...good, ver: "1" },
      { ...good, ver: Number.NaN },
      { ...good, build: "abc 123" },
      { ...good, build: "x".repeat(17) },
      { ...good, build: 1234567 },
      { ...good, build: null },
    ]) {
      expect(parseDebugMessage(bad)).toBeNull();
    }
  });

  it("the start-lead message: validated, own copies ignored", () => {
    const good = { t: "lead", from: "dev-a", eventId: "e1", ms: 250 };
    expect(parseDebugMessage({ ...good, extra: "<b>" })).toEqual(good);
    expect(parseDebugMessage({ ...good, ms: 0 })).toEqual({ ...good, ms: 0 });
    for (const bad of [
      { ...good, ms: -1 },
      { ...good, ms: 5001 },
      { ...good, ms: "250" },
      { ...good, ms: Number.POSITIVE_INFINITY },
      { ...good, from: "" },
      { ...good, eventId: "x".repeat(65) },
      { t: "lead", eventId: "e1", ms: 250 },
    ]) {
      expect(parseDebugMessage(bad)).toBeNull();
    }
  });
});

describe("the two phones' modes compared", () => {
  const v2 = (ver = 1, build: string | null = "abc1234"): SyncIdentity => ({ mode: "v2", ver, build });
  const p4: SyncIdentity = { mode: "p4", ver: null, build: null };
  const p4off: SyncIdentity = { mode: "p4off", ver: null, build: null };

  it("syncMismatch: mode, revision and build; nothing before an answer", () => {
    expect(syncMismatch(v2(), null)).toEqual([]);
    expect(syncMismatch(v2(), v2())).toEqual([]);
    expect(syncMismatch(v2(), p4)).toEqual(["mode"]);
    expect(syncMismatch(v2(), p4off)).toEqual(["mode"]);
    expect(syncMismatch(p4, v2())).toEqual(["mode"]);
    expect(syncMismatch(v2(), v2(2))).toEqual(["version"]);
    expect(syncMismatch(v2(), v2(1, "def5678"))).toEqual(["build"]);
    expect(syncMismatch(v2(), v2(2, "def5678"))).toEqual(["version", "build"]);
    // a build that does not know its commit cannot be told apart
    expect(syncMismatch(v2(1, ""), v2(1, "def5678"))).toEqual([]);
    expect(syncMismatch(v2(), v2(1, ""))).toEqual([]);
    // an older build says nothing about its mode
    expect(syncMismatch(v2(), { mode: null, ver: null, build: null })).toEqual(["unknown"]);
    expect(syncMismatch(p4, p4)).toEqual([]);
    expect(syncMismatch(p4, p4off)).toEqual(["mode"]);
  });

  it("both phones in v2 on one build: no warning; on two builds: the build", () => {
    const same = pair({ ...V2, build: "abc1234" }, { ...V2, build: "abc1234" });
    pingBoth(same.w, same.a, same.b);
    expect(same.a.debug.getSnapshot().sync).toEqual({
      mine: { mode: "v2", ver: 4, build: "abc1234" },
      partner: { mode: "v2", ver: 4, build: "abc1234" },
      mismatch: [],
    });
    expect(same.b.debug.getSnapshot().sync.mismatch).toEqual([]);

    const two = pair({ ...V2, build: "abc1234" }, { ...V2, build: "def5678" });
    pingBoth(two.w, two.a, two.b);
    expect(two.a.debug.getSnapshot().sync).toMatchObject({ partner: { build: "def5678" }, mismatch: ["build"] });
    expect(two.b.debug.getSnapshot().sync).toMatchObject({ partner: { build: "abc1234" }, mismatch: ["build"] });
  });

  it("v2 against the default start: both phones see it", () => {
    const { w, a, b } = pair({ ...V2, build: "abc1234" }, { build: "abc1234" });
    expect(a.debug.getSnapshot().sync).toEqual({ mine: { mode: "v2", ver: 4, build: "abc1234" }, partner: null, mismatch: [] });
    pingBoth(w, a, b);
    expect(a.debug.getSnapshot().sync).toEqual({
      mine: { mode: "v2", ver: 4, build: "abc1234" },
      partner: { mode: "p4", ver: null, build: null },
      mismatch: ["mode"],
    });
    expect(b.debug.getSnapshot().sync).toEqual({
      mine: { mode: "p4", ver: null, build: null },
      partner: { mode: "v2", ver: 4, build: "abc1234" },
      mismatch: ["mode"],
    });
    // the default phone still answers in the old shape
    const pong = b.sent.find((m) => m.t === "pong")!;
    expect(Object.keys(pong).sort()).toEqual(["id", "p4", "pos", "slot", "t", "tab", "to"]);
  });

  it("the default start with P4 off (?p4=0) is told apart from P4 on", () => {
    const { w, a, b } = pair({ engine: { startComp: false } }, {});
    pingBoth(w, a, b);
    expect(a.debug.getSnapshot().sync).toEqual({
      mine: { mode: "p4off", ver: null, build: null },
      partner: { mode: "p4", ver: null, build: null },
      mismatch: ["mode"],
    });
    expect(b.debug.getSnapshot().sync).toMatchObject({ mine: { mode: "p4" }, partner: { mode: "p4off" }, mismatch: ["mode"] });
  });

  it("an older build that reports no mode", () => {
    const w = world();
    const a = w.phone("dev-a", "yigit", V2);
    a.debug.ping();
    a.debug.onMessage({ t: "pong", id: "dev-a-ping-1", to: "dev-a", tab: "tabb", slot: "zumra" });
    expect(a.debug.getSnapshot().sync).toMatchObject({ partner: { mode: null, ver: null, build: null }, mismatch: ["unknown"] });
  });
});

describe("two phones in v2", () => {
  it("a resume: neither phone seeks, the room starts after the sender's start, the network time stays honest", () => {
    // both start 250 ms after playVideo (the prior); 40 ms to Zümra, 70 ms back
    const { w, a, b } = pair(V2, V2);
    const t0 = w.clock.wall;
    a.engine.play();
    const play = a.published.at(-1)!;
    expect(play).toMatchObject({ playing: true, pos: 7, at: t0 + 250 });
    w.run(3000);

    expect(a.player.log).toEqual(["play"]);
    expect(b.player.log).toEqual(["play"]);
    // Zümra predicted -40 ms (the 40 ms it took to reach her): within 300 ms
    expect(b.engine.debugInfo().v2!.last).toEqual({ by: "remote", kind: "resume", seekTo: null, miss: expect.closeTo(-0.04, 9), lead: 0.25 });

    const rowA = a.debug.getSnapshot().rows.find((r) => r.eventId === play.eventId)!;
    const rowB = b.debug.getSnapshot().rows.find((r) => r.eventId === play.eventId)!;
    // her `recvNow - at` is 40 - 250 = -210 ms; the sender's lead message puts the 250 ms back
    expect(rowB).toMatchObject({ dir: "in", net: 40, lead: 250, engine: 0, player: 250 });
    expect(rowA).toMatchObject({ dir: "out", net: 40, lead: 250, inputToSend: 0, ownPlayer: 250, total: 290 });
    // what each player was told and did: no seekTo on either phone
    expect(rowA.steps.map((x) => x.what)).toEqual(["playVideo", "BUFFERING", "PLAYING"]);
    expect(rowB.steps.map((x) => x.what)).toEqual(["playVideo", "BUFFERING", "PLAYING"]);
    // she reported the raw time; the sender added its own lead
    expect(b.sent.filter((m) => m.t === "report").at(-1)).toMatchObject({ net: -210, engine: 0, player: 250 });
    expect(a.sent.filter((m) => m.t === "lead")).toEqual([{ t: "lead", from: "dev-a", eventId: play.eventId, ms: 250 }]);

    // both learned their resume (250 ms); Zümra's video runs 40 ms behind (the network)
    for (const p of [a, b]) expect(p.engine.debugInfo().v2!.samples).toEqual({ cold: 0, resume: 1, resumeSeek: 0, afterSeek: 0 });
    expect((b.player.t - a.player.t) * 1000).toBeCloseTo(-40, 6);
    pingBoth(w, a, b, 3);
    // the ping measurement: the truth within half the delay difference ((40 - 70) / 2 = -15 ms)
    expect(a.debug.getSnapshot().offset.median!).toBeCloseTo(-40 - 15, 0);
  });

  it("the lead message may arrive before the play; only the other phone's, and only for a broadcast row", () => {
    const w = world();
    const b = w.phone("dev-b", "zumra", V2);
    pausedAt7(w, b, w.remote({ pos: 7, playing: false }));
    const play = (eventId: string, ahead: number, source: "broadcast" | "db" = "broadcast") =>
      b.engine.applyRemote(w.remote({ pos: 7, playing: true, at: w.clock.wall + ahead, device: "dev-a", eventId }), source);
    const row = (id: string) => b.debug.getSnapshot().rows.find((r) => r.eventId === id)!;

    // before the play
    b.debug.onMessage({ t: "lead", from: "dev-a", eventId: "p1", ms: 250 });
    play("p1", 210);
    expect(row("p1")).toMatchObject({ net: 40, lead: 250 });
    // one from this phone itself is ignored
    b.debug.onMessage({ t: "lead", from: "dev-b", eventId: "p2", ms: 250 });
    play("p2", 420);
    expect(row("p2")).toMatchObject({ origin: "broadcast", net: -420 });
    expect("lead" in row("p2")).toBe(false);
    // a database copy has no network time and takes no lead, before or after it
    b.debug.onMessage({ t: "lead", from: "dev-a", eventId: "p3", ms: 250 });
    play("p3", 630, "db");
    play("p4", 840, "db");
    b.debug.onMessage({ t: "lead", from: "dev-a", eventId: "p4", ms: 250 });
    for (const id of ["p3", "p4"]) {
      expect(row(id)).toMatchObject({ origin: "db", net: null });
      expect("lead" in row(id)).toBe(false);
    }
  });

  it("a default pair: no lead messages, rows and the JSON keep their old shape", () => {
    const { w, a, b } = pair({}, {});
    a.engine.play();
    w.run(3000);
    pingBoth(w, a, b);
    expect(a.sent.some((m) => m.t === "lead")).toBe(false);
    for (const r of [...a.debug.getSnapshot().rows, ...b.debug.getSnapshot().rows]) expect("lead" in r).toBe(false);
    expect(Object.keys(a.debug.toJSON())).toEqual([
      "app",
      "version",
      "createdAt",
      "slot",
      "tab",
      "partnerTabs",
      "userAgent",
      "p4",
      "engine",
      "rttMs",
      "offsets",
      "rows",
    ]);
  });

  it("the JSON names the mode, the build, what v2 learned and decided, and the other phone", () => {
    const { w, a, b } = pair({ ...V2, build: "abc1234" }, { build: "abc1234" });
    a.engine.play();
    w.run(3000);
    pingBoth(w, a, b);
    const ja = a.debug.toJSON();
    expect(ja).toMatchObject({
      app: "zy-debug",
      version: 2,
      p4: false,
      sync: "v2",
      build: "abc1234",
      v2: {
        version: 4,
        thresholdMs: 300,
        leadsMs: { cold: 1300, resume: 250, resumeSeek: 750 },
        samples: { cold: 0, resume: 1, resumeSeek: 0 },
        last: { by: "own", kind: "resume", seekTo: null, missMs: null, leadMs: 250 },
      },
      partnerSync: { mode: "p4", ver: null, build: null },
      syncMismatch: ["mode"],
    });
    // the default phone's JSON shows only what the other phone runs
    const jb = b.debug.toJSON();
    expect(jb).toMatchObject({ partnerSync: { mode: "v2", ver: 4, build: "abc1234" }, syncMismatch: ["mode"] });
    expect("sync" in jb || "v2" in jb || "build" in jb).toBe(false);
  });
});

describe("two phones in v2: the start after a seek (R1, R3)", () => {
  it("seek -> wait -> play teaches resume on both phones; seek -> play at once teaches afterSeek; then both plan it and neither seeks", () => {
    // a seek on either paused player loads for 700 ms; a start takes 250 ms once loaded
    const { w, a, b } = pair({ ...V2, seekMs: 700 }, { ...V2, seekMs: 700 });

    // 1) Yiğit seeks the paused room and plays two seconds later: the position has loaded
    a.engine.seekTo(40);
    w.run(2000);
    a.engine.play();
    w.run(3000);
    for (const [p, type] of [
      [a, "app"],
      [b, "room"],
    ] as const) {
      expect(p.engine.debugInfo().v2!.starts.at(-1)).toMatchObject({
        kind: "resume",
        seek: { type, by: "yigit", sinceMs: 2000 },
        ms: 250,
        slow: false,
        pool: "resume",
      });
      expect(p.engine.debugInfo().v2!.window).toEqual({ ms: 0, obs: [{ gapMs: 2000, slow: false }] });
    }

    // 2) a seek and Play 100 ms later: still loading, both starts take 850 ms
    a.engine.pause();
    w.run(1000);
    a.engine.seekTo(60);
    w.pass(100);
    a.engine.play();
    w.run(3000);
    for (const [p, type] of [
      [a, "app"],
      [b, "room"],
    ] as const) {
      expect(p.engine.debugInfo().v2!.starts.at(-1)).toMatchObject({
        kind: "resume",
        seek: { type, sinceMs: 100 },
        ms: 850,
        slow: true,
        pool: "afterSeek",
      });
      // the fine start at 2 s and the slow one at 100 ms: the boundary halfway
      expect(p.engine.debugInfo().v2!.window.ms).toBe(1050);
    }

    // 3) the next seek and Play 50 ms later: both phones plan a start after a seek
    a.engine.pause();
    w.run(1000);
    a.engine.seekTo(80);
    w.pass(50);
    a.engine.play();
    expect(a.published.at(-1)!.at - w.clock.wall).toBe(850); // H1 with the afterSeek latency
    w.run(3000);
    expect(a.engine.debugInfo().v2!.last).toEqual({ by: "own", kind: "afterSeek", seekTo: null, miss: null, lead: 0.85 });
    // Zümra's phone got the seek and the play 40 ms late each: 50 ms apart, inside its window too, and 40 ms off: no seek
    expect(b.engine.debugInfo().v2!.last).toEqual({
      by: "remote",
      kind: "afterSeek",
      seekTo: null,
      miss: expect.closeTo(-0.04, 9),
      lead: 0.85,
    });
    for (const p of [a, b]) {
      // only the user's seeks moved either player
      expect(p.player.log.filter((x) => x.startsWith("seek:"))).toEqual(["seek:40.00", "seek:60.00", "seek:80.00"]);
      const v = p.engine.debugInfo().v2!;
      expect(v.samples).toEqual({ cold: 0, resume: 1, resumeSeek: 0, afterSeek: 2 });
      expect(v.leads.afterSeek).toBeCloseTo(0.875, 9);
      expect(v.starts.map((x) => [x.kind, x.pool, x.ms])).toEqual([
        ["resume", "resume", 250],
        ["resume", "afterSeek", 850],
        ["afterSeek", "afterSeek", 900],
      ]);
    }
    // both started 50 ms after the room did; Zümra 40 ms later still (the network)
    expect((b.player.t - a.player.t) * 1000).toBeCloseTo(-40, 6);

    // the JSON: every start with its class, playVideo -> PLAYING, the seek before it and the pool it taught
    const ja = a.debug.toJSON();
    expect(ja.v2).toMatchObject({
      version: 4,
      leadsMs: { cold: 1300, resume: 250, resumeSeek: 750, afterSeek: 875 },
      samples: { cold: 0, resume: 1, resumeSeek: 0, afterSeek: 2 },
      window: {
        ms: 1050,
        obs: [
          { gapMs: 2000, slow: false },
          { gapMs: 100, slow: true },
          { gapMs: 50, slow: true },
        ],
      },
      lastSeek: null,
    });
    const starts = ja.v2!.starts;
    expect(starts).toHaveLength(3);
    expect(Object.keys(starts[0])).toEqual([
      "at",
      "by",
      "eventId",
      "kind",
      "from",
      "seekTo",
      "lastSeek",
      "windowMs",
      "leadMs",
      "resumeMs",
      "playingMs",
      "retriesMs",
      "slow",
      "pool",
      "notLearned",
      "end",
      "blockedMs",
      "sender",
      "lateMs",
      "offMs",
      "aligned",
      "stopMs",
      "leftMs",
      "agreed",
      "progress",
    ]);
    expect(starts[0]).toEqual({
      at: expect.any(Number),
      by: "own",
      eventId: expect.any(String),
      kind: "resume",
      from: { state: "PAUSED", t: 40 },
      seekTo: null,
      lastSeek: { type: "app", by: "yigit", sinceMs: 2000, distS: 33 },
      windowMs: 0,
      leadMs: 250,
      resumeMs: 250,
      playingMs: 250,
      retriesMs: [],
      slow: false,
      pool: "resume",
      notLearned: null,
      end: "playing",
      blockedMs: null,
      sender: null,
      lateMs: 0,
      offMs: 0,
      aligned: false,
      stopMs: null,
      leftMs: null,
      agreed: true,
      progress: [
        { atMs: 0, loadedFraction: null, tickDelayMs: null },
        { atMs: 250, loadedFraction: null, tickDelayMs: null },
      ],
    });
    expect(ja.v2!.current).toBe(true);
    expect(starts[1]).toMatchObject({ kind: "resume", lastSeek: { type: "app", sinceMs: 100 }, windowMs: 0, playingMs: 850, slow: true, pool: "afterSeek" });
    expect(starts[2]).toMatchObject({ kind: "afterSeek", lastSeek: { type: "app", sinceMs: 50 }, windowMs: 1050, leadMs: 850, playingMs: 900, pool: "afterSeek" });
    // Zümra's copy: the same starts, applied from the room, and the seeks are the room's
    const jb = b.debug.toJSON();
    expect(jb.v2!.starts.map((x) => [x.by, x.kind, x.lastSeek?.type, x.lastSeek?.by, x.playingMs, x.pool])).toEqual([
      ["remote", "resume", "room", "yigit", 250, "resume"],
      ["remote", "resume", "room", "yigit", 850, "afterSeek"],
      ["remote", "afterSeek", "room", "yigit", 900, "afterSeek"],
    ]);
    // the plays' rows: neither player was told anything but playVideo for the play
    const rowB = jb.rows.filter((r) => r.kind === "play" && r.dir === "in").at(-1)!;
    expect(rowB.steps.map((x) => x.what)).toEqual(["playVideo", "BUFFERING", "PLAYING"]);
  });

  it("a default pair: nothing of this in the JSON, and P4 still seeks ahead after a seek", () => {
    const { w, a, b } = pair({ seekMs: 700 }, { seekMs: 700 });
    a.engine.seekTo(40);
    w.pass(100);
    a.engine.play();
    w.run(3000);
    expect("v2" in a.debug.toJSON() || "v2" in b.debug.toJSON()).toBe(false);
    expect(a.player.log.slice(0, 3)).toEqual(["seek:40.00", "seek:40.15", "play"]);
  });

  it("a start with a seek of its own keeps where it was sent, to the millisecond, in the JSON", () => {
    const { w, a, b } = pair({ ...V2, seekMs: 700 }, { ...V2, seekMs: 700 });
    a.engine.seekTo(599.9); // to the end (the engine stops 0.25 s before it)
    w.run(2000);
    a.engine.play(); // a replay: placed at the start, a seek before it or not
    w.run(3000);
    const sa = a.debug.toJSON().v2!.starts.at(-1)!;
    expect(sa).toMatchObject({ by: "own", kind: "resumeSeek", seekTo: 0, lastSeek: { type: "app" }, pool: "resumeSeek", end: "playing" });
    // Zümra's phone: sent to where the room is after a seek's start, rounded to the millisecond
    const eb = b.engine.debugInfo().v2!.starts.at(-1)!;
    expect(eb).toMatchObject({ by: "remote", kind: "resumeSeek", pool: "resumeSeek", end: "playing" });
    expect(eb.seekTo).toBeGreaterThan(0);
    expect(eb.seekTo).toBeLessThan(0.2);
    const sb = b.debug.toJSON().v2!.starts.at(-1)!;
    expect(sb).toMatchObject({ kind: "resumeSeek", seekTo: Math.round(eb.seekTo! * 1000) / 1000, lastSeek: { type: "room" } });
  });
});

describe("two phones in v2: one start, whatever each has learned (R5)", () => {
  /** measured on the iPhone: a resume takes about 273 ms; soon after a seek 903 ms once: 630 ms more */
  const SLOW = 630;
  type Side = { learned: boolean; loads: number };
  type Change = (s: PlaybackState, again: boolean) => { ms: number; s?: PlaybackState } | null;

  const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
  /** a phone of another version: it sends no start note, and its second message does not exist */
  const noNote: Change = (s, again) => (again ? null : { ms: 40, s: { ...s, start: undefined } });

  /**
   * Two phones paused at 40 s on one room state, each with its own history from real plays made
   * apart: `learned`: one start 20 ms after a seek took 883 ms; else it has never made one.
   * `loads`: how long a paused seek loads on it from now on (ms). `late`: as YouTube's page, both
   * read the old position until then.
   */
  function room(yigit: Side, zumra: Side, engines: [PhoneOptions, PhoneOptions] = [V2, V2], late = true) {
    const w = world();
    const model = { startMs: 273, seekMs: SLOW, reseekMs: 310, late };
    const a = w.phone("dev-a", "yigit", { ...model, ...engines[0] });
    const b = w.phone("dev-b", "zumra", { ...model, ...engines[1] });
    const first = w.remote({ pos: 7, playing: false });
    for (const [p, side] of [
      [a, yigit],
      [b, zumra],
    ] as const) {
      pausedAt7(w, p, first);
      if (!side.learned) continue;
      p.engine.seekTo(300);
      w.pass(20);
      p.engine.play();
      w.run(3000);
      p.engine.pause();
      w.run(1500);
      expect(p.engine.debugInfo().v2!.samples).toEqual({ cold: 0, resume: 0, resumeSeek: 0, afterSeek: 1 });
    }
    const again = w.remote({ pos: 40, playing: false });
    for (const p of [a, b]) p.engine.applyRemote(again, "db");
    w.run(3000);
    a.player.seekMs = yigit.loads;
    b.player.seekMs = zumra.loads;
    for (const p of [a, b]) p.forget();
    return { w, a, b };
  }

  /** what `from` sends reaches `to` as `change` says: after `ms`, changed, or not at all (null); `again`: a play sent once more (announce) */
  function carry(w: World, from: Phone, to: Phone, change: Change = () => ({ ms: 40 })) {
    from.wire.debug = (m) => w.later(() => to.debug.onMessage(copy(m)), 40);
    from.wire.state = (s) => {
      const x = change(s, from.announced.at(-1) === s);
      if (x) w.later(() => to.engine.applyRemote(copy(x.s ?? s)), x.ms);
    };
  }

  /** Yiğit seeks the paused room to 100 s and presses Play 20 ms later; then how far ahead Zümra's video is (ms), 1 s and 5 s on */
  function seekAndPlay({ w, a, b }: ReturnType<typeof room>, ab?: Change, ba?: Change) {
    carry(w, a, b, ab);
    carry(w, b, a, ba);
    a.engine.seekTo(100);
    w.pass(20);
    a.engine.play();
    w.run(1000);
    const early = (b.player.t - a.player.t) * 1000;
    w.run(4000);
    return { early: Math.round(early), later: Math.round((b.player.t - a.player.t) * 1000) };
  }

  const LEARNED_SLOW: Side = { learned: true, loads: SLOW };
  const LEARNED_FAST: Side = { learned: true, loads: 0 };
  const NEW_SLOW: Side = { learned: false, loads: SLOW };
  const NEW_FAST: Side = { learned: false, loads: 0 };
  /** how far apart the two phones' timelines are (ms), not their players */
  const apart = ({ a, b }: ReturnType<typeof room>) => Math.round((b.engine.debugInfo().room! - a.engine.debugInfo().room!) * 1000);

  /**
   * Zümra's video minus Yiğit's 5 s after Play (ms): each phone deciding from its own learning (before R5; the
   * engine before it gives the same numbers), and with R5. -10: Zümra's first seek to the other start is given 300 ms and
   * takes 310; the next one is given what it took
   */
  const cases: { yigit: Side; zumra: Side; before: number; now: number }[] = [
    { yigit: LEARNED_SLOW, zumra: LEARNED_SLOW, before: -40, now: -40 },
    { yigit: LEARNED_SLOW, zumra: LEARNED_FAST, before: 570, now: -10 },
    { yigit: LEARNED_SLOW, zumra: NEW_SLOW, before: -40, now: -40 },
    { yigit: LEARNED_SLOW, zumra: NEW_FAST, before: 570, now: -10 }, // the risk as reported
    { yigit: LEARNED_FAST, zumra: LEARNED_SLOW, before: -650, now: -10 },
    { yigit: LEARNED_FAST, zumra: LEARNED_FAST, before: -40, now: -40 },
    { yigit: LEARNED_FAST, zumra: NEW_SLOW, before: -650, now: -10 },
    { yigit: LEARNED_FAST, zumra: NEW_FAST, before: -40, now: -40 },
    { yigit: NEW_SLOW, zumra: LEARNED_SLOW, before: 480, now: -40 }, // two alike phones: a needless seek on Zümra's
    { yigit: NEW_SLOW, zumra: LEARNED_FAST, before: 1110, now: -10 }, // the other way round is worse
    { yigit: NEW_SLOW, zumra: NEW_SLOW, before: -40, now: -40 },
    { yigit: NEW_SLOW, zumra: NEW_FAST, before: 570, now: -10 },
    { yigit: NEW_FAST, zumra: LEARNED_SLOW, before: -130, now: -10 },
    { yigit: NEW_FAST, zumra: LEARNED_FAST, before: 500, now: -40 },
    { yigit: NEW_FAST, zumra: NEW_SLOW, before: -650, now: -10 },
    { yigit: NEW_FAST, zumra: NEW_FAST, before: -40, now: -40 },
  ];

  it.each([true, false])("16 pairs of histories and phones: one decision on both, no needless seek, together once the sender's start is measured (late reports: %s)", (late) => {
    for (const { yigit, zumra, now } of cases) {
      const name = JSON.stringify({ yigit, zumra });
      const r = room(yigit, zumra, [V2, V2], late);
      const d = seekAndPlay(r);
      const [va, vb] = [r.a, r.b].map((p) => p.engine.debugInfo().v2!);
      const [sa, sb] = [va.starts.at(-1)!, vb.starts.at(-1)!];
      // Zümra's phone made Yiğit's start: that class and lead, not what it had learned itself
      expect([sa.kind, sa.lead], name).toEqual(yigit.learned ? ["afterSeek", 0.883] : ["resume", 0.25]);
      expect([sb.kind, sb.lead, sb.seekTo], name).toEqual([sa.kind, sa.lead, null]);
      expect(sb.sender, name).toEqual({ kind: sa.kind, lead: sa.lead * 1000, learned: yigit.learned });
      // two alike phones: 40 ms apart (the way), nothing to correct; else one seek, on Zümra's phone only
      const alike = yigit.loads === zumra.loads;
      expect(d.later, name).toBe(now);
      expect(vb.aligns, name).toBe(alike ? 0 : 1);
      expect(r.a.player.log, name).toEqual(["seek:100.00", "play"]);
      expect(r.b.player.log.length, name).toBe(alike ? 2 : 3);
      // one play, one measured start, sent back once; nothing taken for a scrub or corrected as drift
      expect([r.a.published.length, r.a.announced.length, r.b.published.length, r.b.announced.length], name).toEqual([2, 1, 0, 1]);
      expect([r.a.engine.debugInfo().corrections, r.b.engine.debugInfo().corrections], name).toEqual([0, 0]);
      // and both go by the same timeline from then on
      expect([sa.agreed, apart(r)], name).toEqual([true, 0]);

      // again: Yiğit's phone starts as it has learned by now, Zümra's makes the same start, and its seek there is exact now
      r.a.engine.pause();
      r.w.run(2000);
      r.a.engine.seekTo(200);
      r.w.pass(20);
      r.a.engine.play();
      r.w.run(5000);
      const moved = r.b.engine.debugInfo().v2!.aligns - vb.aligns;
      const [na, nb] = [r.a, r.b].map((p) => p.engine.debugInfo().v2!.starts.at(-1)!);
      expect([nb.kind, nb.lead, nb.seekTo], name).toEqual([na.kind, na.lead, null]);
      expect(moved, name).toBe(alike ? 0 : 1);
      expect(Math.round((r.b.player.t - r.a.player.t) * 1000), name).toBe(alike ? -40 : 0);
    }
  });

  it("the same pairs without the note: what the two histories cost before R5 (and still do with a phone of another version)", () => {
    for (const { yigit, zumra, before } of cases) {
      const r = room(yigit, zumra, [V2, V2], false);
      expect(seekAndPlay(r, noNote).later, JSON.stringify({ yigit, zumra })).toBe(before);
      expect(r.b.engine.debugInfo().v2!.starts.at(-1)).toMatchObject({ kind: expect.any(String), sender: null, off: null, aligned: null });
      // Zümra's phone decided by its own learning: sent ahead when only it had learned slow starts after a seek
      expect(r.b.player.log).toEqual(!yigit.learned && zumra.learned ? ["seek:100.00", "seek:100.54", "play"] : ["seek:100.00", "play"]);
    }
  });

  it("a slow channel: the play up to 300 ms late is just started, later it is sent ahead once; together either way", () => {
    for (const { yigit, zumra } of cases)
      for (const ms of [120, 290, 450, 900]) {
        const name = JSON.stringify({ yigit, zumra, ms });
        const r = room(yigit, zumra);
        const d = seekAndPlay(r, () => ({ ms }));
        const start = r.b.engine.debugInfo().v2!.starts.at(-1)!;
        expect(start.seekTo === null, name).toBe(ms <= 300);
        expect(Math.abs(d.later), name).toBeLessThanOrEqual(300);
        expect(r.b.engine.debugInfo().v2!.aligns, name).toBeLessThanOrEqual(1);
        expect(r.b.published, name).toEqual([]);
        expect(apart(r), name).toBe(0);
      }
  });

  it("lost messages: without the second one both keep the plan, as before; without the play the second one is the play", () => {
    const pairOf = () => room(LEARNED_SLOW, NEW_FAST);
    // the second message lost: Zümra's video starts at once, 570 ms ahead; under 1 s, so left to the drift rule
    const second = pairOf();
    expect(seekAndPlay(second, (_, again) => (again ? null : { ms: 40 }))).toEqual({ early: 570, later: 570 });
    expect(second.b.engine.debugInfo()).toMatchObject({ corrections: 0, v2: { aligns: 0 } });
    expect(second.b.engine.debugInfo().v2!.starts.at(-1)).toMatchObject({ kind: "afterSeek", late: null, off: null });
    // Yiğit's phone has heard nothing back, so it stays on the plan too: one timeline
    expect([second.a.engine.debugInfo().v2!.starts.at(-1)!.agreed, apart(second)]).toEqual([false, 0]);
    // one of them reconnects: whoever answers the hello, both are on the measured start, and Zümra's video is moved to it
    for (const who of ["a", "b"] as const) {
      const r = pairOf();
      let lost = true;
      seekAndPlay(r, (_, again) => (again && lost ? null : { ms: 40 }));
      lost = false;
      const [from, to] = who === "a" ? [r.a, r.b] : [r.b, r.a];
      r.w.later(() => to.engine.applyRemote(copy(from.engine.shared!)), 40);
      r.w.run(4000);
      expect([r.a.engine.debugInfo().v2!.starts.at(-1)!.agreed, apart(r)], who).toEqual([true, 0]);
      expect(Math.abs((r.b.player.t - r.a.player.t) * 1000), who).toBeLessThanOrEqual(100);
      expect(r.b.engine.debugInfo().v2!.aligns, who).toBe(1);
    }
    // the answer lost: Zümra's phone goes by it, Yiğit's does not know; the next hello settles that too
    const answer = pairOf();
    seekAndPlay(answer, undefined, () => null);
    expect(Math.abs((answer.b.player.t - answer.a.player.t) * 1000)).toBeLessThanOrEqual(100);
    expect(answer.a.engine.debugInfo().v2!.starts.at(-1)!.agreed).toBe(false);
    answer.a.engine.applyRemote(copy(answer.b.engine.shared!));
    expect(answer.a.engine.debugInfo().v2!.starts.at(-1)!.agreed).toBe(true);
    // or Zümra's phone reconnects: Yiğit's sends what it holds, which does not say that Zümra's goes by it, so that is said again
    const again = pairOf();
    let gone = true;
    seekAndPlay(again, undefined, () => (gone ? null : { ms: 40 }));
    expect(again.b.announced).toHaveLength(1);
    gone = false;
    again.w.later(() => again.b.engine.applyRemote(copy(again.a.engine.shared!)), 40);
    again.w.run(2000);
    expect([again.a.engine.debugInfo().v2!.starts.at(-1)!.agreed, apart(again), again.a.announced.length, again.b.announced.length]).toEqual([true, 0, 1, 2]);
    // the play lost: Zümra's phone starts with the second message, aimed at the real start
    const first = pairOf();
    const d = seekAndPlay(first, (s, again) => (s.playing && !again ? null : { ms: 40 }));
    expect(Math.abs(d.later)).toBeLessThanOrEqual(300);
    expect(first.b.player.log.filter((x) => x === "play")).toHaveLength(1);
    // the play overtaken by the second message: the same, and the play then changes nothing
    const late = pairOf();
    const e = seekAndPlay(late, (s, again) => ({ ms: s.playing && !again ? 2500 : 40 }));
    expect(e.later).toBe(d.later);
    expect(late.b.player.log).toEqual(first.b.player.log);
  });

  it("the other phone comes later: the first one's player, put on the plan by a return meanwhile, joins the common start as well", () => {
    for (const returns of [false, true]) {
      const page = { hidden: false };
      // Yiğit's video starts 633 ms later than its phone told; Zümra's phone is not there
      const r = room(NEW_SLOW, NEW_FAST, [{ engine: { syncV2: true, hidden: () => page.hidden } }, V2]);
      let there = false;
      const only: Change = () => (there ? { ms: 40 } : null);
      seekAndPlay(r, only, only);
      if (returns) {
        page.hidden = true;
        r.a.engine.onHidden();
        r.a.shows(PS.PAUSED);
        r.w.run(20_000);
        page.hidden = false;
        r.a.engine.resync();
      }
      r.w.run(5000);
      // it comes in: the row first, then what Yiğit's phone answers its hello
      there = true;
      r.b.engine.applyRemote({ ...copy(r.a.published.at(-1)!), by: "", device: "", start: undefined }, "db");
      r.w.later(() => r.b.engine.applyRemote(copy(r.a.engine.shared!)), 80);
      r.w.run(8000);
      expect([r.a.engine.debugInfo().v2!.starts[0].agreed, apart(r)], String(returns)).toEqual([true, 0]);
      expect(Math.abs((r.b.player.t - r.a.player.t) * 1000), String(returns)).toBeLessThanOrEqual(100);
      expect(r.a.engine.debugInfo().v2!.aligns, String(returns)).toBe(returns ? 1 : 0);
      expect([r.a.published.length, r.b.published.length], String(returns)).toEqual([2, 0]);
    }
  });

  it("a phone that reloads takes the play from the database and the measured start from the other phone's answer", () => {
    // the second pair: Yiğit's start is 633 ms later than it told, so the plan and the measured start are far apart
    for (const [yigit, who] of [
      [LEARNED_SLOW, "dev-a"],
      [LEARNED_SLOW, "dev-b"],
      [NEW_SLOW, "dev-a"],
      [NEW_SLOW, "dev-b"],
    ] as const) {
      const name = `${who} ${yigit.learned}`;
      const r = room(yigit, NEW_FAST);
      seekAndPlay(r);
      const play = r.a.published.at(-1)!;
      const partner = who === "dev-a" ? r.b : r.a;
      // the page again, same tab id: a cued player, nothing learned; the row has the plan only
      const back = r.w.phone(who, who === "dev-a" ? "yigit" : "zumra", { ...V2, startMs: 273, reseekMs: 310, late: true });
      back.engine.applyRemote({ ...play, at: Math.round(play.at), by: "", device: "", start: undefined }, "db");
      r.w.later(() => back.shows(PS.PLAYING), 1200);
      // its hello: the other phone sends what it holds
      r.w.later(() => back.engine.applyRemote(copy(partner.engine.shared!)), 80);
      r.w.run(8000);
      expect(back.engine.shared!.start!.began, name).toBe(r.a.engine.shared!.start!.began);
      expect(Math.abs(back.player.t - partner.player.t) * 1000, name).toBeLessThanOrEqual(300);
      expect(back.published, name).toEqual([]);
      // it says that it goes by it, once, and that ends it
      expect(back.announced.map((s) => s.start!.began), name).toEqual([r.a.engine.shared!.start!.began]);
      expect(Math.round((back.engine.debugInfo().room! - partner.engine.debugInfo().room!) * 1000), name).toBe(0);
    }
  });

  it("the default start on one phone: it takes no notice of the note, and a v2 phone gets none; both say why", () => {
    // v2 sends, the default phone receives: exactly what it does without the note
    const run = (ab?: Change) => {
      const r = room(LEARNED_SLOW, NEW_FAST, [V2, {}]);
      const d = seekAndPlay(r, ab);
      return { ...r, d };
    };
    const withNote = run();
    const without = run(noNote);
    expect(withNote.b.player.log).toEqual(without.b.player.log);
    expect(withNote.d).toEqual(without.d);
    expect("v2" in withNote.b.debug.toJSON()).toBe(false);
    expect(withNote.b.announced).toEqual([]);

    // the play itself lost on the way to it: it takes the second message as the play, and still goes by `at`. That it
    // sends this back when Yiğit's phone reconnects is no agreement, so Yiğit's stays on `at` as well: one timeline
    const lost = room(NEW_SLOW, NEW_FAST, [V2, {}]);
    seekAndPlay(lost, (s, again) => (s.playing && !again ? null : { ms: 40 }));
    const held = copy(lost.b.engine.shared!);
    expect(held.start!.began! - held.at).toBeCloseTo(SLOW + 3, 6); // 883 ms where 250 were planned
    lost.a.engine.applyRemote(held);
    lost.w.run(1000);
    expect([lost.a.engine.debugInfo().v2!.starts.at(-1)!.agreed, apart(lost)]).toEqual([false, 0]);

    // the default phone sends: no note, so this one decides from what it has learned, as before
    const back = room(NEW_FAST, LEARNED_FAST, [{}, V2]);
    seekAndPlay(back);
    expect(back.a.published.some((s) => "start" in s)).toBe(false);
    expect(back.a.announced).toEqual([]);
    expect(back.b.engine.debugInfo().v2!.starts.at(-1)).toMatchObject({ sender: null, late: null, off: null });

    for (const r of [withNote, back]) {
      pingBoth(r.w, r.a, r.b);
      for (const p of [r.a, r.b]) expect(p.debug.getSnapshot().sync.mismatch).toEqual(["mode"]);
    }
  });

  it("v2 of another revision on one phone: its note is not used, and the panel names both revisions", () => {
    /** that phone's messages: its play, its second message and its ping answers all say `ver` */
    const other = (ver: number): Change => (s) => ({ ms: 40, s: s.start ? { ...s, start: { ...s.start, ver } } : s });
    for (const { yigit, zumra } of cases) {
      const plain = room(yigit, zumra);
      const expected = seekAndPlay(plain, noNote);
      for (const ver of [3, 5]) {
        const r = room(yigit, zumra);
        expect(seekAndPlay(r, other(ver)), JSON.stringify({ yigit, zumra, ver })).toEqual(expected);
        expect(r.b.player.log).toEqual(plain.b.player.log);
        expect(r.b.engine.debugInfo().v2!.starts.at(-1)!.sender).toBeNull();
      }
    }
    const r = room(LEARNED_SLOW, NEW_FAST);
    r.b.debug.onMessage({ t: "pong", id: "none", to: "dev-b", sync: "v2", ver: 2 });
    r.b.debug.ping();
    const id = (r.b.sent.at(-1) as Extract<DebugMessage, { t: "ping" }>).id;
    r.b.debug.onMessage({ t: "pong", id, to: "dev-b", tab: "deva", slot: "yigit", p4: false, sync: "v2", ver: 2, build: "" });
    expect(r.b.debug.getSnapshot().sync).toMatchObject({ mine: { ver: 4 }, partner: { mode: "v2", ver: 2 }, mismatch: ["version"] });
  });

  it("the JSON shows it on both phones: what was told, how late the sender really began, how far off this phone was", () => {
    const r = room(LEARNED_SLOW, NEW_FAST);
    seekAndPlay(r);
    const [ja, jb] = [r.a, r.b].map((p) => p.debug.toJSON().v2!);
    expect(ja.aligns).toBe(0);
    // once Zümra's phone goes by it too, Yiğit's own player is compared with it as well: it is where that start is
    expect(ja.starts.at(-1)).toMatchObject({ by: "own", kind: "afterSeek", leadMs: 883, sender: null, lateMs: 0, offMs: 0, aligned: false, agreed: true });
    expect(jb.aligns).toBe(1);
    expect(jb.starts.at(-1)).toMatchObject({
      by: "remote",
      kind: "afterSeek",
      sender: { kind: "afterSeek", leadMs: 883, learned: true },
      lateMs: 0,
      offMs: 570,
      aligned: true,
      stopMs: 310,
      leftMs: -10,
      agreed: null,
    });
    // Zümra's seek stopped the player for 310 ms, not the 300 it was given at first
    expect([ja.alignLeadMs, jb.alignLeadMs]).toEqual([300, 310]);
    // a sender that has not measured such a start yet says so
    const first = room(NEW_SLOW, NEW_FAST);
    seekAndPlay(first);
    expect(first.b.debug.toJSON().v2!.starts.at(-1)!.sender).toEqual({ kind: "resume", leadMs: 250, learned: false });
    // the second message is no event of its own: one row for the play on each phone
    const play = r.a.published.at(-1)!.eventId;
    expect(r.a.announced.map((x) => x.eventId)).toEqual([play]);
    for (const p of [r.a, r.b]) expect(p.debug.getSnapshot().rows.filter((x) => x.eventId === play)).toHaveLength(1);
    expect(r.b.debug.getSnapshot().rows.find((x) => x.eventId === play)).toMatchObject({ dir: "in", origin: "broadcast", net: 40 });
    // the newest record is the start the phone is in, until the room is paused
    expect([ja.current, jb.current]).toEqual([true, true]);
    r.a.engine.pause();
    r.w.run(1000);
    expect([r.a, r.b].map((p) => p.debug.toJSON().v2!.current)).toEqual([false, false]);
  });
});
