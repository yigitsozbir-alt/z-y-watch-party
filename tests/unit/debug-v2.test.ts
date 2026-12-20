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

/** Like YouTube on a phone: a play buffers, then plays after `startMs`; a pause shows at once. */
class AutoPlayer implements PlayerAdapter {
  st: number = PS.UNSTARTED;
  t = 0;
  id: string | null = null;
  log: string[] = [];
  constructor(
    private readonly report: (st: number, ms: number) => void,
    private readonly startMs: number,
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
    this.report(PS.PLAYING, this.startMs);
  }
  pause() {
    this.log.push("pause");
    if (this.st === PS.PLAYING || this.st === PS.BUFFERING) this.report(PS.PAUSED, 0);
  }
  seek(t: number) {
    this.log.push(`seek:${t.toFixed(2)}`);
    this.t = t;
  }
  currentTime() {
    return this.t;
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
    const player = new AutoPlayer((st, ms) => later(() => shows(st), ms), opts.startMs ?? 250);
    const events: TraceEvent[] = [];
    const sent: DebugMessage[] = [];
    const published: PlaybackState[] = [];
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
      player.log.length = 0;
    };
    return { device, engine, player, events, sent, published, debug, shows, forget, wire };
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
      { t: "pong", id: "q1", to: "dev-b", tab: "deva", slot: "yigit", p4: false, sync: "v2", ver: 1, build: "abc1234", pos },
    ]);
    // a build that does not know its commit sends ""
    const b = w.phone("dev-c", "zumra", V2);
    b.debug.onMessage({ t: "ping", id: "q2", from: "dev-b" });
    expect(b.sent[0]).toMatchObject({ sync: "v2", ver: 1, build: "" });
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
      mine: { mode: "v2", ver: 1, build: "abc1234" },
      partner: { mode: "v2", ver: 1, build: "abc1234" },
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
    expect(a.debug.getSnapshot().sync).toEqual({ mine: { mode: "v2", ver: 1, build: "abc1234" }, partner: null, mismatch: [] });
    pingBoth(w, a, b);
    expect(a.debug.getSnapshot().sync).toEqual({
      mine: { mode: "v2", ver: 1, build: "abc1234" },
      partner: { mode: "p4", ver: null, build: null },
      mismatch: ["mode"],
    });
    expect(b.debug.getSnapshot().sync).toEqual({
      mine: { mode: "p4", ver: null, build: null },
      partner: { mode: "v2", ver: 1, build: "abc1234" },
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
    for (const p of [a, b]) expect(p.engine.debugInfo().v2!.samples).toEqual({ cold: 0, resume: 1, resumeSeek: 0 });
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
        version: 1,
        thresholdMs: 300,
        leadsMs: { cold: 800, resume: 250, resumeSeek: 750 },
        samples: { cold: 0, resume: 1, resumeSeek: 0 },
        last: { by: "own", kind: "resume", seekTo: null, missMs: null, leadMs: 250 },
      },
      partnerSync: { mode: "p4", ver: null, build: null },
      syncMismatch: ["mode"],
    });
    // the default phone's JSON shows only what the other phone runs
    const jb = b.debug.toJSON();
    expect(jb).toMatchObject({ partnerSync: { mode: "v2", ver: 1, build: "abc1234" }, syncMismatch: ["mode"] });
    expect("sync" in jb || "v2" in jb || "build" in jb).toBe(false);
  });
});
