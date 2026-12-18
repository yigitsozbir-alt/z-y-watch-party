import { describe, expect, it } from "vitest";
import { DebugLog, debugSettings, parseDebugMessage, type DebugMessage, type PartnerPosition } from "../../src/lib/debug/measure";
import {
  PS,
  SyncEngine,
  type EngineDebugInfo,
  type PlaybackState,
  type PlayerAdapter,
  type TraceEvent,
} from "../../src/lib/sync/engine";

/** Like YouTube: commands only take effect when the test reports the player's next state. */
class LazyPlayer implements PlayerAdapter {
  st: number = PS.UNSTARTED;
  t = 0;
  id: string | null = null;
  log: string[] = [];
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
  }
  pause() {
    this.log.push("pause");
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

/** Like YouTube on a phone: a play buffers, then plays after `startMs`; a pause shows at once. */
class AutoPlayer extends LazyPlayer {
  constructor(
    private readonly report: (st: number, ms: number) => void,
    private readonly startMs: number,
  ) {
    super();
  }
  play() {
    super.play();
    if (this.st === PS.PLAYING || this.st === PS.BUFFERING) return;
    this.report(PS.BUFFERING, 10);
    this.report(PS.PLAYING, this.startMs);
  }
  pause() {
    super.pause();
    if (this.st === PS.PLAYING || this.st === PS.BUFFERING) this.report(PS.PAUSED, 0);
  }
}

const VID = "dQw4w9WgXcQ";
const EPOCH = 1_700_000_000_000;

interface PhoneOptions {
  /** this phone's server clock is off by this much (ms) */
  clockErr?: number;
  /** the player starts on its own, `startMs` after a play */
  auto?: { startMs: number };
  tab?: string;
}

/** Phones on one server-synchronised clock; each has its own monotonic clock. */
function world() {
  const clock = { wall: EPOCH };
  const timers: { at: number; fn: () => void }[] = [];
  const players: LazyPlayer[] = [];
  const engines: SyncEngine[] = [];
  let remoteIds = 0;

  const step = (ms: number) => {
    clock.wall += ms;
    for (const p of players) if (p.st === PS.PLAYING) p.t += ms / 1000;
  };
  /** advance time, firing scheduled timers on time (no ticks) */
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
  /** advance time with the 250 ms tick */
  const run = (ms: number) => {
    for (let i = 0; i < ms / 250; i++) {
      pass(250);
      engines.forEach((e) => e.tick());
    }
  };

  const later = (fn: () => void, ms: number) => timers.push({ at: clock.wall + ms, fn });

  const phone = (device: string, slot: string, monoOffset: number, traced = true, opts: PhoneOptions = {}) => {
    const err = opts.clockErr ?? 0;
    const player = opts.auto ? new AutoPlayer((st, ms) => later(() => shows(st), ms), opts.auto.startMs) : new LazyPlayer();
    const events: TraceEvent[] = [];
    const sent: DebugMessage[] = [];
    const published: PlaybackState[] = [];
    /** where this phone's messages go (see link()) */
    const wire: { debug: ((m: DebugMessage) => void) | null; state: ((s: PlaybackState) => void) | null } = {
      debug: null,
      state: null,
    };
    const mono = () => clock.wall - EPOCH + monoOffset;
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
      srv: () => clock.wall + err,
      probe: () => probe(),
      tab: opts.tab ?? device.replace(/[^A-Za-z0-9]/g, ""),
    });
    const engine = new SyncEngine({
      device,
      slot,
      now: () => clock.wall + err,
      mono,
      newId: () => `${device}-${++ids}`,
      publish: (s) => {
        published.push(s);
        wire.state?.(s);
      },
      schedule: later,
      trace: traced
        ? (e) => {
            events.push(e);
            debug.onTrace(e);
          }
        : undefined,
    });
    probe = () => engine.debugInfo();
    engine.attach(player);
    players.push(player);
    engines.push(engine);
    /** the player reports a new state, as YouTube's onStateChange would */
    const shows = (st: number) => {
      player.st = st;
      engine.onPlayerState(st);
    };
    const forget = () => {
      events.length = 0;
      sent.length = 0;
      player.log.length = 0;
    };
    return { device, engine, player, events, sent, published, debug, mono, shows, forget, wire };
  };

  /** a state made on the other phone ("dev-b") */
  const remote = (p: Partial<PlaybackState>): PlaybackState => ({
    videoId: VID,
    playing: false,
    pos: 0,
    at: clock.wall,
    eventId: `remote-${++remoteIds}`,
    by: "zumra",
    device: "dev-b",
    ...p,
  });

  return { clock, pass, run, phone, remote, later };
}

type World = ReturnType<typeof world>;
type Phone = ReturnType<World["phone"]>;

/** a room paused at 7 s on a video this player has played before */
function pausedAt7(w: World, ph: Phone, from = w.remote({ pos: 7, playing: false })) {
  ph.engine.applyRemote(from, "db");
  ph.shows(PS.PAUSED);
  w.run(3000);
  ph.forget();
}

function playingFrom0(w: World, ph: Phone) {
  ph.engine.applyRemote(w.remote({ pos: 0, playing: true }));
  ph.shows(PS.PLAYING);
  w.run(3000);
  ph.forget();
}

const of = <T extends TraceEvent["type"]>(ph: Phone, type: T) =>
  ph.events.filter((e): e is Extract<TraceEvent, { type: T }> => e.type === type);

/** the timing chain of a change, without the player's own calls and states */
const chain = (ph: Phone) => ph.events.filter((e) => e.type !== "call" && e.type !== "state");

/** Two phones on the room channel, with a delay each way (ms); messages are serialised. */
function link(w: World, a: Phone, b: Phone, ab: number, ba: number) {
  const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
  a.wire.debug = (m) => w.later(() => b.debug.onMessage(copy(m)), ab);
  b.wire.debug = (m) => w.later(() => a.debug.onMessage(copy(m)), ba);
  a.wire.state = (s) => w.later(() => b.engine.applyRemote(copy(s)), ab);
  b.wire.state = (s) => w.later(() => a.engine.applyRemote(copy(s)), ba);
}

describe("engine trace (?debug=1)", () => {
  it("times a received play: network, engine and player", () => {
    const w = world();
    const a = w.phone("dev-a", "yigit", 10_000);
    pausedAt7(w, a);

    const s = w.remote({ pos: 7, playing: true, at: w.clock.wall - 120 }); // 120 ms on the way
    const t0 = a.mono();
    a.engine.applyRemote(s);
    expect(a.events).toEqual([
      { type: "received", eventId: s.eventId, kind: "play", source: "broadcast", from: "dev-b", at: s.at, recvNow: w.clock.wall, recvMono: t0 },
      // a paused player is first moved to where playback will start (P4), then started
      { type: "command", eventId: s.eventId, cmd: "seek", mono: t0 },
      // every call to the player, with its target, the player's time and the room's timeline
      { type: "call", cmd: "seek", t: expect.closeTo(7.27, 9), cur: 7, room: expect.closeTo(7.12, 9), mono: t0 },
      { type: "call", cmd: "play", t: null, cur: expect.closeTo(7.27, 9), room: expect.closeTo(7.12, 9), mono: t0 },
    ]);
    expect(a.player.log).toEqual(["seek:7.27", "play"]);

    w.pass(180);
    a.shows(PS.PLAYING);
    expect(a.events.slice(4)).toEqual([
      // the state the player reported (it buffered at 7.27 while the timeline moved on to 7.30)...
      { type: "state", state: PS.PLAYING, cur: expect.closeTo(7.27, 9), room: expect.closeTo(7.3, 9), mono: t0 + 180 },
      // ...and the effect it completes
      { type: "effect", eventId: s.eventId, state: PS.PLAYING, mono: t0 + 180 },
    ]);
    expect(a.debug.getSnapshot().rows[0].steps).toEqual([
      { dt: 0, srv: s.at + 120, what: "seekTo", t: 7.27, cur: 7, room: 7.12 },
      { dt: 0, srv: s.at + 120, what: "playVideo", t: null, cur: 7.27, room: 7.12 },
      { dt: 180, srv: s.at + 300, what: "PLAYING", t: null, cur: 7.27, room: 7.3 },
    ]);
    expect(a.debug.getSnapshot().rows[0]).toMatchObject({
      dir: "in",
      kind: "play",
      origin: "broadcast",
      net: 120,
      engine: 0,
      player: 180,
      total: null,
    });
    // the sender is told each part as it is measured
    expect(a.sent.filter((m) => m.t === "report")).toEqual([
      { t: "report", to: "dev-b", eventId: s.eventId, net: 120, engine: null, player: null },
      { t: "report", to: "dev-b", eventId: s.eventId, net: 120, engine: 0, player: null },
      { t: "report", to: "dev-b", eventId: s.eventId, net: 120, engine: 0, player: 180 },
    ]);
  });

  it("our own Play button: sent at once, our player timed from there", () => {
    const w = world();
    const a = w.phone("dev-a", "yigit", 10_000);
    pausedAt7(w, a);

    const t0 = a.mono();
    a.engine.play();
    const [sent] = of(a, "sent");
    expect(sent).toMatchObject({ kind: "play", origin: "app", inputMono: t0, sendMono: t0 });
    expect(of(a, "effect")).toEqual([]); // the player has not started yet
    expect(of(a, "command")).toEqual([]); // commands are timed for received states only

    w.pass(90);
    a.shows(PS.PLAYING);
    expect(of(a, "effect")).toEqual([{ type: "effect", eventId: sent.eventId, state: PS.PLAYING, mono: t0 + 90 }]);
    expect(a.debug.getSnapshot().rows[0]).toMatchObject({ dir: "out", origin: "app", inputToSend: 0, ownPlayer: 90, total: null });
  });

  it("a pause on the YouTube controls counts from the moment the player paused (P2 window)", () => {
    const w = world();
    const a = w.phone("dev-a", "yigit", 10_000);
    playingFrom0(w, a);

    const t0 = a.mono();
    a.shows(PS.PAUSED);
    expect(chain(a)).toEqual([]); // not sent before the pause window
    expect(of(a, "state")).toEqual([{ type: "state", state: PS.PAUSED, cur: 3, room: 3, mono: t0 }]);
    w.pass(401);
    const sent = of(a, "sent");
    expect(sent).toEqual([
      { type: "sent", eventId: expect.any(String), kind: "pause", origin: "youtube", inputMono: t0, sendMono: t0 + 401 },
    ]);
    expect(of(a, "effect")).toEqual([]); // the player already shows it
    expect(a.debug.getSnapshot().rows[0]).toMatchObject({ dir: "out", kind: "pause", origin: "youtube", inputToSend: 401 });
    // the row is made 400 ms after the PAUSED it starts with, and still lists it
    expect(a.debug.getSnapshot().rows[0].steps.map((x) => [x.what, x.dt])).toEqual([["PAUSED", 0]]);
  });

  it("a play on the YouTube controls counts from the start of buffering (P1)", () => {
    const w = world();
    const a = w.phone("dev-a", "yigit", 10_000);
    pausedAt7(w, a);

    const t0 = a.mono();
    a.shows(PS.BUFFERING);
    w.pass(300);
    a.shows(PS.PLAYING);
    expect(of(a, "sent")).toEqual([
      { type: "sent", eventId: expect.any(String), kind: "play", origin: "youtube", inputMono: t0, sendMono: t0 + 300 },
    ]);
  });

  it("a scrub on the YouTube controls counts from the sample before it (upper bound)", () => {
    const w = world();
    const a = w.phone("dev-a", "yigit", 10_000);
    playingFrom0(w, a);

    const before = a.mono(); // run() ended with a tick: the last sample was taken now
    a.player.t = 200;
    w.run(250);
    expect(of(a, "sent")).toEqual([
      { type: "sent", eventId: expect.any(String), kind: "seek", origin: "youtube", inputMono: before, sendMono: before + 250 },
    ]);
  });

  it("a pause the player already shows (both paused at once) is timed at once, and broadcast only once", () => {
    const w = world();
    const a = w.phone("dev-a", "yigit", 10_000);
    playingFrom0(w, a);

    a.shows(PS.PAUSED); // a pause on YouTube's controls, still in its 400 ms window...
    w.pass(100);
    const t0 = a.mono();
    const s = w.remote({ pos: a.player.t, playing: false }); // ...when the other phone's pause arrives
    a.engine.applyRemote(s);
    expect(chain(a)).toEqual([
      expect.objectContaining({ type: "received", eventId: s.eventId, kind: "pause" }),
      { type: "effect", eventId: s.eventId, state: PS.PAUSED, mono: t0 },
    ]);
    expect(of(a, "call")).toEqual([]);
    expect(a.player.log).toEqual([]); // nothing to do: no command, no seek
    expect(a.debug.getSnapshot().rows[0]).toMatchObject({ dir: "in", kind: "pause", engine: null, player: 0 });
    w.pass(400);
    expect(of(a, "sent")).toEqual([]); // the room's pause won: ours is not broadcast too
    expect(a.published).toEqual([]);
  });

  it("a copy from the database has no network time and is not reported back", () => {
    const w = world();
    const a = w.phone("dev-a", "yigit", 10_000);
    const s = w.remote({ pos: 30, playing: false, at: w.clock.wall - 90_000 }); // made 90 s ago
    a.engine.applyRemote(s, "db");
    expect(of(a, "received")[0]).toMatchObject({ kind: "video", source: "db" });
    expect(of(a, "command")[0]).toMatchObject({ cmd: "load" });
    // a paused room's video is cued, not started
    expect(of(a, "call")).toEqual([{ type: "call", cmd: "cue", t: 30, cur: 0, room: 30, mono: a.mono() }]);
    w.pass(400);
    a.shows(PS.CUED);
    expect(a.debug.getSnapshot().rows[0]).toMatchObject({ dir: "in", origin: "db", net: null, engine: 0, player: 400 });
    expect(a.sent).toEqual([]);
  });

  it("a load that starts playback is told apart from a cue", () => {
    const w = world();
    const a = w.phone("dev-a", "yigit", 10_000);
    a.engine.applyRemote(w.remote({ pos: 12, playing: true }));
    expect(of(a, "call").map((c) => [c.cmd, c.t])).toEqual([["load", 12]]);
    expect(a.debug.getSnapshot().rows[0].steps.map((x) => x.what)).toEqual(["loadVideoById"]);
  });

  it("tracing changes nothing the player is told or the room is sent", () => {
    const script = (traced: boolean) => {
      const w = world();
      const a = w.phone("dev-a", "yigit", 10_000, traced);
      a.engine.applyRemote(w.remote({ pos: 0, playing: true }));
      a.shows(PS.PLAYING);
      w.run(3000);
      a.shows(PS.PAUSED); // YouTube controls
      w.pass(401);
      w.run(1000);
      a.engine.play(); // our button
      w.pass(80);
      a.shows(PS.PLAYING);
      w.run(1000);
      a.engine.applyRemote(w.remote({ pos: 120, playing: true }));
      a.shows(PS.BUFFERING);
      w.pass(200);
      a.shows(PS.PLAYING);
      w.run(2000);
      a.player.t = 300; // scrub
      w.run(500);
      a.engine.applyRemote(w.remote({ pos: 310, playing: false }));
      a.shows(PS.PAUSED);
      w.run(1000);
      a.engine.seekTo(42);
      w.run(1000);
      return { log: a.player.log, published: a.published, events: a.events.length };
    };
    const traced = script(true);
    const plain = script(false);
    expect(traced.events).toBeGreaterThan(10);
    expect(plain.events).toBe(0);
    expect(traced.log).toEqual(plain.log);
    expect(traced.published).toEqual(plain.published);
    expect(traced.published.length).toBeGreaterThanOrEqual(4);
  });
});

describe("DebugLog", () => {
  function log(device = "dev-a") {
    const t = { mono: 1000, wall: EPOCH };
    const sent: DebugMessage[] = [];
    let n = 0;
    const d = new DebugLog({
      device,
      slot: "yigit",
      newId: () => `p${++n}`,
      send: (m) => sent.push(m),
      mono: () => t.mono,
      wall: () => t.wall,
      tab: "taba",
    });
    return { d, t, sent };
  }

  it("adds the other phone's report to our row and totals the chain", () => {
    const { d } = log();
    d.onTrace({ type: "sent", eventId: "e1", kind: "pause", origin: "youtube", inputMono: 600, sendMono: 1001 });
    d.onMessage({ t: "report", to: "dev-a", eventId: "e1", net: 95.4, engine: 0.6, player: null });
    expect(d.getSnapshot().rows[0]).toMatchObject({ inputToSend: 401, net: 95.4, engine: 0.6, player: null, total: null });
    d.onMessage({ t: "report", to: "dev-a", eventId: "e1", net: 95.4, engine: 0.6, player: 160 });
    expect(d.getSnapshot().rows[0]).toMatchObject({ inputToSend: 401, net: 95.4, engine: 0.6, player: 160, total: 657 });
  });

  it("ignores reports for another phone, unknown events, incoming rows and malformed ones", () => {
    const { d } = log();
    d.onTrace({ type: "sent", eventId: "e1", kind: "play", origin: "app", inputMono: 1000, sendMono: 1000 });
    d.onTrace({ type: "received", eventId: "e2", kind: "play", source: "broadcast", from: "dev-b", at: 5000, recvNow: 5100, recvMono: 2000 });
    const before = d.getSnapshot();
    d.onMessage({ t: "report", to: "dev-c", eventId: "e1", net: 1, engine: 1, player: 1 });
    d.onMessage({ t: "report", to: "dev-a", eventId: "nope", net: 1, engine: 1, player: 1 });
    d.onMessage({ t: "report", to: "dev-a", eventId: "e2", net: 1, engine: 1, player: 1 });
    d.onMessage({ t: "report", to: "dev-a", eventId: "e1", net: "1", engine: 1, player: 1 });
    d.onMessage("report");
    expect(d.getSnapshot()).toBe(before);
    expect(before.rows.map((r) => [r.eventId, r.net, r.total])).toEqual([
      ["e2", 100, null],
      ["e1", null, null],
    ]);
  });

  it("measures the round trip to the other phone", () => {
    const { d, t, sent } = log();
    d.ping();
    expect(sent).toEqual([{ t: "ping", id: "p1", from: "dev-a" }]);
    expect(d.getSnapshot().partnerDebug).toBe(false);
    t.mono += 80;
    d.onMessage({ t: "pong", id: "p1", to: "dev-a" });
    d.ping();
    t.mono += 120;
    d.onMessage({ t: "pong", id: "p2", to: "dev-a" });
    d.ping();
    t.mono += 100;
    d.onMessage({ t: "pong", id: "p3", to: "dev-a" });
    expect(d.getSnapshot().rtt).toEqual({ last: 100, median: 100, samples: 3 });
    expect(d.getSnapshot().partnerDebug).toBe(true);

    // a duplicate, an unknown id or another phone's pong adds nothing
    d.onMessage({ t: "pong", id: "p3", to: "dev-a" });
    d.onMessage({ t: "pong", id: "p9", to: "dev-a" });
    d.ping();
    d.onMessage({ t: "pong", id: "p4", to: "dev-c" });
    expect(d.getSnapshot().rtt.samples).toBe(3);

    // no answer for a while: the other phone is shown as not measuring
    t.mono += 6001;
    d.ping();
    expect(d.getSnapshot().partnerDebug).toBe(false);
  });

  it("keeps the last 20 round trips; the median of an even count is the middle pair's mean", () => {
    const { d, t } = log();
    for (let i = 1; i <= 25; i++) {
      d.ping();
      t.mono += i * 10;
      d.onMessage({ t: "pong", id: `p${i}`, to: "dev-a" });
    }
    // samples 60..250 ms remain: the median of 20 is (150 + 160) / 2
    expect(d.getSnapshot().rtt).toEqual({ last: 250, median: 155, samples: 20 });
  });

  it("answers the other phone's ping, not its own, with its tab and seat", () => {
    const { d, sent } = log();
    d.onMessage({ t: "ping", id: "q1", from: "dev-b" });
    d.onMessage({ t: "ping", id: "q2", from: "dev-a" });
    // no player to read here: the answer carries no position
    expect(sent).toEqual([{ t: "pong", id: "q1", to: "dev-b", tab: "taba", slot: "yigit" }]);
  });

  it("reports each measured part of a live change back to its sender", () => {
    const { d, sent } = log();
    d.onTrace({ type: "received", eventId: "e2", kind: "pause", source: "broadcast", from: "dev-b", at: 5000, recvNow: 5090.26, recvMono: 2000 });
    d.onTrace({ type: "command", eventId: "e2", cmd: "pause", mono: 2000.4 });
    d.onTrace({ type: "effect", eventId: "e2", state: PS.PAUSED, mono: 2150 });
    expect(sent).toEqual([
      { t: "report", to: "dev-b", eventId: "e2", net: 90.3, engine: null, player: null },
      { t: "report", to: "dev-b", eventId: "e2", net: 90.3, engine: 0.4, player: null },
      { t: "report", to: "dev-b", eventId: "e2", net: 90.3, engine: 0.4, player: 149.6 },
    ]);
  });

  it("validates debug messages: ids, finite bounded times, no extra fields", () => {
    const long = "x".repeat(65);
    expect(parseDebugMessage({ t: "ping", id: "a", from: "b", extra: "<b>" })).toEqual({ t: "ping", id: "a", from: "b" });
    expect(parseDebugMessage({ t: "report", to: "a", eventId: "e", net: null, engine: 0, player: 12.5 })).toEqual({
      t: "report",
      to: "a",
      eventId: "e",
      net: null,
      engine: 0,
      player: 12.5,
    });
    const report = { t: "report", to: "a", eventId: "e", net: 1, engine: 0, player: 0 };
    for (const bad of [
      null,
      "ping",
      42,
      {},
      { t: "hack", id: "a" },
      { t: "ping", id: long, from: "b" },
      { t: "ping", id: "", from: "b" },
      { t: "ping", id: 7, from: "b" },
      { t: "pong", id: "a" },
      { ...report, to: long },
      { ...report, net: Number.NaN },
      { ...report, net: Number.POSITIVE_INFINITY },
      { ...report, engine: 600_001 },
      { ...report, player: -600_001 },
      { ...report, net: "90" },
      { ...report, player: undefined },
    ]) {
      expect(parseDebugMessage(bad)).toBeNull();
    }
  });

  it("shows the newest 20 rows, copies 50, and keeps device ids and clock readings out", () => {
    const { d } = log();
    for (let i = 1; i <= 59; i++) d.onTrace({ type: "sent", eventId: `e${i}`, kind: "seek", origin: "app", inputMono: i, sendMono: i });
    d.onTrace({ type: "received", eventId: "e60", kind: "play", source: "broadcast", from: "dev-b", at: 5000, recvNow: 5100, recvMono: 2000 });
    const snap = d.getSnapshot();
    expect(snap.rows).toHaveLength(20);
    expect(snap.rows[0].eventId).toBe("e60");
    expect(snap.rows[19].eventId).toBe("e41");
    const json = d.toJSON();
    expect(json).toMatchObject({ app: "zy-debug", version: 2, slot: "yigit", tab: "taba", createdAt: new Date(EPOCH).toISOString() });
    expect(json.rows).toHaveLength(50);
    expect(json.rows[0].eventId).toBe("e11");
    const text = JSON.stringify(json);
    expect(text).not.toMatch(/dev-a|dev-b|Mono|"from"/);
  });

  it("works as a React external store: same snapshot until something changes", () => {
    const { d } = log();
    let calls = 0;
    const off = d.subscribe(() => calls++);
    const s1 = d.getSnapshot();
    expect(d.getSnapshot()).toBe(s1);
    d.onTrace({ type: "sent", eventId: "e1", kind: "play", origin: "app", inputMono: 1, sendMono: 1 });
    expect(calls).toBe(1);
    expect(d.getSnapshot()).not.toBe(s1);
    d.clear();
    expect(calls).toBe(2);
    expect(d.getSnapshot().rows).toEqual([]);
    off();
    d.onTrace({ type: "sent", eventId: "e2", kind: "play", origin: "app", inputMono: 1, sendMono: 1 });
    expect(calls).toBe(2);
  });
});

describe("two phones (?debug=1 on both)", () => {
  it("the receiving phone's parts come back and complete the sender's row", () => {
    const w = world();
    const a = w.phone("dev-a", "yigit", 10_000);
    const b = w.phone("dev-b", "zumra", 55_555); // unrelated monotonic clocks
    const start = w.remote({ pos: 7, playing: false, device: "dev-x" });
    pausedAt7(w, a, start);
    pausedAt7(w, b, start);

    // round trip: 70 ms each way
    a.debug.ping();
    w.pass(70);
    a.sent.splice(0).forEach((m) => b.debug.onMessage(m));
    w.pass(70);
    b.sent.splice(0).forEach((m) => a.debug.onMessage(m));
    expect(a.debug.getSnapshot().rtt.last).toBe(140);

    // Yiğit taps Play
    a.engine.play();
    const s = a.published.at(-1)!;
    w.pass(60);
    a.shows(PS.PLAYING);
    w.pass(40); // 100 ms after sending, the broadcast reaches Zümra
    b.engine.applyRemote(s);
    w.pass(150);
    b.shows(PS.PLAYING);
    b.sent.splice(0).forEach((m) => a.debug.onMessage(m));

    const row = a.debug.getSnapshot().rows.find((r) => r.eventId === s.eventId);
    expect(row).toMatchObject({
      dir: "out",
      kind: "play",
      origin: "app",
      inputToSend: 0,
      ownPlayer: 60,
      net: 100,
      engine: 0,
      player: 150,
      total: 250,
    });
    expect(b.debug.getSnapshot().rows[0]).toMatchObject({ dir: "in", eventId: s.eventId, net: 100, engine: 0, player: 150 });
  });
});

describe("?debug=1 settings", () => {
  it("?p4=0 turns P4 off only together with ?debug=1", () => {
    expect(debugSettings("?debug=1&p4=0")).toEqual({ debug: true, p4: false });
    expect(debugSettings("?p4=0&debug=1")).toEqual({ debug: true, p4: false });
    expect(debugSettings("?debug=1")).toEqual({ debug: true, p4: true });
    expect(debugSettings("?debug=1&p4=1")).toEqual({ debug: true, p4: true });
    expect(debugSettings("?debug=1&p4=off")).toEqual({ debug: true, p4: true });
    // without the panel nothing changes
    expect(debugSettings("?p4=0")).toEqual({ debug: false, p4: true });
    expect(debugSettings("?debug=0&p4=0")).toEqual({ debug: false, p4: true });
    expect(debugSettings("")).toEqual({ debug: false, p4: true });
  });
});

describe("steps: what the player was told and reported", () => {
  function log() {
    const t = { mono: 1000, wall: EPOCH };
    const d = new DebugLog({ device: "dev-a", slot: "yigit", newId: () => "x", send: () => undefined, mono: () => t.mono, wall: () => t.wall, tab: "taba" });
    return { d, t };
  }
  const steps = (d: DebugLog, eventId: string) =>
    d.getSnapshot().rows.find((r) => r.eventId === eventId)!.steps.map((x) => [x.what, x.dt]);

  it("each row lists the steps until the next row, also the ones before it was made, for at most 15 s", () => {
    const { d } = log();
    d.onTrace({ type: "received", eventId: "e1", kind: "play", source: "broadcast", from: "dev-b", at: 5000, recvNow: 5100, recvMono: 2000 });
    d.onTrace({ type: "call", cmd: "seek", t: 7.27, cur: 7, room: 7.12, mono: 2000 });
    d.onTrace({ type: "call", cmd: "play", t: null, cur: 7.27, room: 7.12, mono: 2000 });
    d.onTrace({ type: "state", state: PS.BUFFERING, cur: 7.27, room: 7.16, mono: 2040 });
    d.onTrace({ type: "state", state: PS.PLAYING, cur: 7.27, room: 7.88, mono: 2760 });
    // a pause on YouTube's controls: PAUSED (read a moment before the engine's own reading), sent 400 ms later
    d.onTrace({ type: "state", state: PS.PAUSED, cur: 10, room: 10, mono: 4999.7 });
    d.onTrace({ type: "sent", eventId: "e2", kind: "pause", origin: "youtube", inputMono: 5000, sendMono: 5400 });
    // a drift correction 20 s later belongs to no row
    d.onTrace({ type: "call", cmd: "seek", t: 30, cur: 29, room: 29.8, mono: 25_000 });

    expect(steps(d, "e1")).toEqual([
      ["seekTo", 0],
      ["playVideo", 0],
      ["BUFFERING", 40],
      ["PLAYING", 760],
    ]);
    expect(steps(d, "e2")).toEqual([["PAUSED", -0.3]]);
    expect(d.getSnapshot().rows.find((r) => r.eventId === "e1")!.steps[0]).toEqual({
      dt: 0,
      srv: EPOCH,
      what: "seekTo",
      t: 7.27,
      cur: 7,
      room: 7.12,
    });
    // the copy holds the same steps
    expect(d.toJSON().rows.map((r) => r.steps.length)).toEqual([4, 1]);
  });

  it("names every command after the YouTube call it makes, and keeps at most 24 steps a row", () => {
    const { d } = log();
    d.onTrace({ type: "sent", eventId: "e1", kind: "video", origin: "app", inputMono: 1000, sendMono: 1000 });
    const calls = ["cue", "load", "seek", "play", "pause"] as const;
    calls.forEach((cmd, i) => d.onTrace({ type: "call", cmd, t: cmd === "play" || cmd === "pause" ? null : 1, cur: 0, room: 0, mono: 1000 + i }));
    [PS.UNSTARTED, PS.ENDED, PS.CUED, 4].forEach((state, i) => d.onTrace({ type: "state", state, cur: 0, room: null, mono: 1010 + i }));
    expect(steps(d, "e1").map(([what]) => what)).toEqual([
      "cueVideoById",
      "loadVideoById",
      "seekTo",
      "playVideo",
      "pauseVideo",
      "UNSTARTED",
      "ENDED",
      "CUED",
      "STATE 4",
    ]);
    for (let i = 0; i < 40; i++) d.onTrace({ type: "state", state: PS.BUFFERING, cur: 0, room: 0, mono: 1100 + i });
    expect(steps(d, "e1")).toHaveLength(24);
  });
});

describe("distance between the two videos (ping answers)", () => {
  function phoneLog() {
    const t = { mono: 1000, wall: EPOCH };
    const me: EngineDebugInfo = {
      vt: 10,
      st: PS.PLAYING,
      vid: VID,
      ev: "e1",
      room: 10,
      startComp: true,
      startLead: 0.15,
      seekLead: 0.25,
      lastDrift: 0,
      corrections: 0,
    };
    const sent: DebugMessage[] = [];
    let n = 0;
    const d = new DebugLog({
      device: "dev-a",
      slot: "yigit",
      newId: () => `p${++n}`,
      send: (m) => sent.push(m),
      mono: () => t.mono,
      wall: () => t.wall,
      probe: () => ({ ...me }),
      tab: "taba",
    });
    /** time passes; a playing player moves on */
    const pass = (ms: number) => {
      t.mono += ms;
      t.wall += ms;
      if (me.st === PS.PLAYING) me.vt! += ms / 1000;
    };
    return { d, me, sent, pass };
  }
  const partner = (p: Partial<PartnerPosition> = {}): PartnerPosition => ({
    vt: 10,
    st: PS.PLAYING,
    vid: VID,
    ev: "e1",
    drift: 0,
    ...p,
  });
  const pong = (id: string, pos?: PartnerPosition, extra: Record<string, unknown> = {}) => ({
    t: "pong",
    id,
    to: "dev-a",
    tab: "tabb",
    slot: "zumra",
    p4: true,
    ...(pos ? { pos } : {}),
    ...extra,
  });
  /** one ping: `out` ms to the other phone, where `pos(ourTime)` is read, `back` ms to return */
  function trip(x: ReturnType<typeof phoneLog>, out: number, back: number, pos: (ourTime: number) => PartnerPosition, extra = {}) {
    x.d.ping();
    const id = (x.sent.at(-1) as { id: string }).id;
    x.pass(out);
    const p = pos(x.me.vt!);
    x.pass(back);
    x.d.onMessage(pong(id, p, extra));
  }

  it("compares the other video with ours half way through the round trip: no clock involved", () => {
    const x = phoneLog();
    // the other video is 0.5 s ahead; 30 ms there and 90 ms back
    trip(x, 30, 90, (ours) => partner({ vt: ours + 0.5 }));
    // half way (60 ms) we were 30 ms further than when it read its own: 470 ms, within the ±60 ms bound
    expect(x.d.getSnapshot().offset).toMatchObject({
      median: 470,
      samples: 1,
      bound: 60,
      partnerTabs: 1,
      partnerP4: true,
      lastSteady: {
        offset: 470,
        rtt: 120,
        mode: "playing",
        steady: true,
        why: null,
        ev: "e1",
        tab: "tabb",
        me: { st: PS.PLAYING, vt: 10.06 },
        partner: { st: PS.PLAYING, vt: 10.53, drift: 0, p4: true },
      },
    });
    // the same delay each way: exact
    trip(x, 60, 60, (ours) => partner({ vt: ours + 0.5 }));
    expect(x.d.getSnapshot().offset.lastSteady!.offset).toBe(500);
    trip(x, 60, 60, (ours) => partner({ vt: ours + 0.5 }));
    expect(x.d.getSnapshot().offset).toMatchObject({ median: 500, samples: 3, bound: 60 });
  });

  it("paused on both phones: exact whatever the delays; a new room state starts a new median", () => {
    const x = phoneLog();
    trip(x, 60, 60, (ours) => partner({ vt: ours + 0.5 }));
    x.me.st = PS.PAUSED;
    x.me.ev = "e2";
    trip(x, 10, 200, (ours) => partner({ st: PS.PAUSED, vt: ours - 0.2, ev: "e2" }));
    expect(x.d.getSnapshot().offset).toMatchObject({ median: -200, samples: 1, bound: 0, lastSteady: { mode: "paused", ev: "e2" } });
  });

  it("leaves out what is not a steady comparison, and says why", () => {
    const x = phoneLog();
    trip(x, 50, 50, (ours) => partner({ vt: ours + 0.1 }));
    const why = () => x.d.getSnapshot().offset.last!.why;
    trip(x, 50, 50, (ours) => partner({ vt: ours, st: PS.BUFFERING }));
    expect(why()).toBe("states");
    // a cued player may report 0 s: it is not compared with a paused one
    x.me.st = PS.PAUSED;
    trip(x, 50, 50, () => partner({ vt: 0, st: PS.CUED }));
    expect(why()).toBe("states");
    x.me.st = PS.PLAYING;
    trip(x, 50, 50, (ours) => partner({ vt: ours, vid: "aaaaaaaaaaa" }));
    expect(why()).toBe("video");
    trip(x, 50, 50, (ours) => partner({ vt: ours, ev: "e0" }));
    expect(why()).toBe("event");
    // our player jumped 2 s during the round trip: the half-way point is meaningless
    x.d.ping();
    const id = (x.sent.at(-1) as { id: string }).id;
    x.pass(50);
    const p = partner({ vt: x.me.vt! });
    x.me.vt! += 2;
    x.pass(50);
    x.d.onMessage(pong(id, p));
    expect(why()).toBe("jump");
    // only the first one counts
    expect(x.d.getSnapshot().offset).toMatchObject({ median: 100, samples: 1, lastSteady: { offset: 100 } });
    expect(x.d.toJSON().offsets.map((o) => o.why)).toEqual([null, "states", "states", "video", "event", "jump"]);
  });

  it("ignores another tab of this same person, counts tabs that answer, and works with answers without a position", () => {
    const x = phoneLog();
    x.d.ping();
    x.pass(40);
    // our own other tab answers first: neither a round trip nor a distance
    x.d.onMessage(pong("p1", partner({ vt: 99 }), { slot: "yigit", tab: "tabz" }));
    expect(x.d.getSnapshot().rtt.samples).toBe(0);
    expect(x.d.getSnapshot().partnerDebug).toBe(false);
    // the other phone's answer still counts
    x.d.onMessage(pong("p1", partner({ vt: x.me.vt! })));
    expect(x.d.getSnapshot().rtt.samples).toBe(1);
    expect(x.d.getSnapshot().offset.samples).toBe(1);
    // an older version answers without a position: round trip only
    x.d.ping();
    x.pass(40);
    x.d.onMessage({ t: "pong", id: "p2", to: "dev-a" });
    expect(x.d.getSnapshot().rtt.samples).toBe(2);
    expect(x.d.toJSON().offsets).toHaveLength(1);
    // a second tab on the other phone answers too: shown as a warning
    trip(x, 20, 20, (ours) => partner({ vt: ours }), { tab: "tabc", p4: false });
    expect(x.d.getSnapshot().offset).toMatchObject({ partnerTabs: 2, partnerP4: false });
    expect(x.d.toJSON().partnerTabs).toEqual(["tabb", "tabc"]);
  });

  it("answers a ping with its P4 setting and where its own video is", () => {
    const x = phoneLog();
    x.me.lastDrift = -0.0123;
    x.d.onMessage({ t: "ping", id: "q1", from: "dev-b" });
    expect(x.sent).toEqual([
      {
        t: "pong",
        id: "q1",
        to: "dev-b",
        tab: "taba",
        slot: "yigit",
        p4: true,
        pos: { vt: 10, st: PS.PLAYING, vid: VID, ev: "e1", drift: -12.3 },
      },
    ]);
    // it parses on the other side
    expect(parseDebugMessage(JSON.parse(JSON.stringify(x.sent[0])))).toEqual(x.sent[0]);
    // no player yet (no video open): the P4 setting still goes
    x.me.vt = null;
    x.me.st = null;
    x.d.onMessage({ t: "ping", id: "q2", from: "dev-b" });
    expect(x.sent[1]).toEqual({ t: "pong", id: "q2", to: "dev-b", tab: "taba", slot: "yigit", p4: true });
  });

  it("validates the position in an answer", () => {
    const good = { t: "pong", id: "a", to: "b", tab: "tabb", slot: "zumra", p4: false, pos: partner() };
    expect(parseDebugMessage({ ...good, extra: 1, pos: { ...partner(), extra: "<b>" } })).toEqual(good);
    for (const bad of [
      { ...good, tab: "a-b" },
      { ...good, tab: "" },
      { ...good, tab: "x".repeat(17) },
      { ...good, slot: "" },
      { ...good, pos: null },
      { ...good, pos: "10" },
      { ...good, pos: { ...partner(), vt: Number.NaN } },
      { ...good, pos: { ...partner(), vt: -1 } },
      { ...good, pos: { ...partner(), vt: "10" } },
      { ...good, pos: { ...partner(), st: 4 } },
      { ...good, pos: { ...partner(), vid: "x".repeat(65) } },
      { ...good, pos: { ...partner(), ev: 7 } },
      { ...good, p4: "yes" },
      { ...good, p4: null },
      { ...good, pos: { ...partner(), drift: "0" } },
      { ...good, pos: { ...partner(), drift: Number.POSITIVE_INFINITY } },
    ]) {
      expect(parseDebugMessage(bad)).toBeNull();
    }
  });
});

describe("two phones: pairing the two copies", () => {
  it("rows pair by event id, steps line up on the server clock, and the distance is measured without the clocks", () => {
    const w = world();
    // Zümra's phone starts slower, and its server clock is 80 ms ahead
    const a = w.phone("dev-a", "yigit", 10_000, true, { auto: { startMs: 60 }, tab: "taba" });
    const b = w.phone("dev-b", "zumra", 55_555, true, { auto: { startMs: 300 }, clockErr: 80, tab: "tabb" });
    const start = w.remote({ pos: 7, playing: false, device: "dev-x" });
    pausedAt7(w, a, start);
    pausedAt7(w, b, start);
    link(w, a, b, 40, 70); // 40 ms to Zümra, 70 ms back

    // Yiğit taps Play
    a.engine.play();
    const play = a.published.at(-1)!;
    w.run(3000);

    // the same event on both phones: out on one, in on the other
    const rowA = a.debug.getSnapshot().rows.find((r) => r.eventId === play.eventId)!;
    const rowB = b.debug.getSnapshot().rows.find((r) => r.eventId === play.eventId)!;
    expect(rowA).toMatchObject({ dir: "out", kind: "play", origin: "app" });
    expect(rowB).toMatchObject({ dir: "in", kind: "play", origin: "broadcast" });
    // Zümra's report fills Yiğit's row with exactly her numbers; her clock error shows in "net"
    expect(rowB).toMatchObject({ net: 120, engine: 0, player: 300 });
    expect(rowA).toMatchObject({ inputToSend: 0, ownPlayer: 60, net: 120, engine: 0, player: 300, total: 420 });
    // what each player was told and did
    expect(rowA.steps.map((x) => [x.what, x.dt])).toEqual([
      ["seekTo", 0],
      ["playVideo", 0],
      ["BUFFERING", 10],
      ["PLAYING", 60],
    ]);
    expect(rowB.steps.map((x) => [x.what, x.dt])).toEqual([
      ["seekTo", 0],
      ["playVideo", 0],
      ["BUFFERING", 10],
      ["PLAYING", 300],
    ]);
    // P4: each seeks ahead of the room's timeline by its start latency (150 ms before any learning)
    expect((rowB.steps[0].t! - rowB.steps[0].room!) * 1000).toBeCloseTo(150, 6);
    // on the server clock Zümra's PLAYING came 40 + 300 - 60 = 280 ms later, plus her clock's 80 ms
    const playing = (r: typeof rowA) => r.steps.find((x) => x.what === "PLAYING")!.srv;
    expect(playing(rowB) - playing(rowA)).toBe(360);

    // pings both ways for a while
    for (let i = 0; i < 5; i++) {
      a.debug.ping();
      w.run(1000);
      b.debug.ping();
      w.run(1000);
    }
    const truth = (b.player.t - a.player.t) * 1000; // the real distance: Zümra minus Yiğit
    const oa = a.debug.getSnapshot().offset;
    const ob = b.debug.getSnapshot().offset;
    // within half the delay difference ((40 - 70) / 2 = -15 ms), mirrored on the two phones
    expect(oa).toMatchObject({ samples: 5, bound: 55, lastSteady: { mode: "playing", ev: play.eventId, tab: "tabb" } });
    expect(ob).toMatchObject({ samples: 5, bound: 55, lastSteady: { mode: "playing", ev: play.eventId, tab: "taba" } });
    expect(oa.median!).toBeCloseTo(truth - 15, 0);
    expect(ob.median!).toBeCloseTo(-truth + 15, 0);
    expect(oa.median! + ob.median!).toBeCloseTo(0, 0);
    // Zümra's clock error moved her video 80 ms; the drift (measured on each phone's own clock)
    // cannot see that, the ping measurement does
    const driftA = a.engine.debugInfo().lastDrift!;
    const driftB = b.engine.debugInfo().lastDrift!;
    expect(truth).toBeCloseTo((driftB - driftA) * 1000 + 80, 6);

    // Yiğit pauses: both stop on the same position, compared exactly
    a.engine.pause();
    const pause = a.published.at(-1)!;
    w.run(1000);
    for (let i = 0; i < 2; i++) {
      a.debug.ping();
      b.debug.ping();
      w.run(1000);
    }
    expect(a.debug.getSnapshot().offset).toMatchObject({ median: 0, samples: 2, bound: 0, lastSteady: { mode: "paused", ev: pause.eventId } });
    expect(b.debug.getSnapshot().offset).toMatchObject({ median: 0, samples: 2, bound: 0, lastSteady: { mode: "paused", ev: pause.eventId } });

    // the two copies name each other, and hold no device ids or clock readings
    const ja = a.debug.toJSON();
    const jb = b.debug.toJSON();
    expect([ja.tab, ja.partnerTabs, jb.tab, jb.partnerTabs]).toEqual(["taba", ["tabb"], "tabb", ["taba"]]);
    expect(ja.p4).toBe(true);
    expect(jb.offsets.every((o) => o.partner.p4)).toBe(true);
    const ids = (j: typeof ja) => j.rows.map((r) => `${r.dir}:${r.eventId}`);
    expect(ids(ja)).toEqual(expect.arrayContaining([`out:${play.eventId}`, `out:${pause.eventId}`]));
    expect(ids(jb)).toEqual(expect.arrayContaining([`in:${play.eventId}`, `in:${pause.eventId}`]));
    // (event ids are made from the device name in this test world, so the ids are matched whole)
    for (const j of [ja, jb]) expect(JSON.stringify(j)).not.toMatch(/"dev-a"|"dev-b"|"dev-x"|Mono|"from"/);
  });
});
