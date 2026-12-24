/**
 * ?debug=1 measurements. Splits each play / pause / seek into where its time
 * went: this phone (input -> send), the network (send -> receive), the sync
 * engine (receive -> player command) and the player (command -> it shows it).
 *
 * The receiving phone reports its share back over the room channel ("dbg"
 * broadcasts), so the sender sees the whole chain. A ping between the phones
 * measures the round trip without relying on their clocks. Its answer also
 * carries the other phone's video position, which gives the real distance
 * between the two videos, again without relying on either clock.
 *
 * Each row also lists, in order, every command the player was given (seekTo,
 * playVideo, ...) and every state it reported (BUFFERING, PLAYING, PAUSED, ...).
 * Nothing is stored on the server; the log lives in this tab and can be copied as JSON.
 */

import {
  PS,
  median,
  type CallReason,
  type EngineDebugInfo,
  type PlayerCall,
  type SeekInfo,
  type TraceEvent,
  type TraceKind,
} from "../sync/engine";

/** The other phone's player, read when it answered our ping. */
export interface PartnerPosition {
  /** its video time (s) */
  vt: number;
  /** its player state (PS) */
  st: number;
  vid: string | null;
  /** the room state it holds */
  ev: string | null;
  /** its player minus its room timeline (ms), null when not playing */
  drift: number | null;
}

export type DebugMessage =
  | { t: "ping"; id: string; from: string }
  /**
   * the answer: who answered, its P4 setting, and where its video is (once it has a player);
   * in ?sync=v2 also the start prototype's name, revision and the build's commit
   */
  | {
      t: "pong";
      id: string;
      to: string;
      tab?: string;
      slot?: string;
      p4?: boolean;
      sync?: string;
      ver?: number;
      build?: string;
      pos?: PartnerPosition;
    }
  | { t: "report"; to: string; eventId: string; net: number | null; engine: number | null; player: number | null }
  /** ?sync=v2: the sender started the room's timeline `ms` after sending this play (H1) */
  | { t: "lead"; from: string; eventId: string; ms: number };

type PongMessage = Extract<DebugMessage, { t: "pong" }>;

/** One command given to the player, or one state it reported. */
export interface DebugStep {
  /** ms since the row started (out: the input, in: the receipt), on this phone's monotonic clock */
  dt: number;
  /** server-synchronised epoch ms: lines up with the other phone's steps (within the clocks' error) */
  srv: number;
  /**
   * a YouTube IFrame API call (seekTo, playVideo, ...) or a state the player reported (PLAYING, ...);
   * ?sync=v2 (R8): also onAutoplayBlocked, PAGE_HIDDEN and PAGE_VISIBLE
   */
  what: string;
  /** seekTo / load: where it goes (s) */
  t: number | null;
  /** the player's time (s): just before a call, or when it reported a state */
  cur: number | null;
  /** where the room's timeline was at that moment (s) */
  room: number | null;
  /** ?sync=v2 only (R8, absent otherwise): why the engine gave this call */
  why?: CallReason;
}

export interface DebugRow {
  eventId: string;
  /** out: this phone made the change; in: it came from the other phone (or the database) */
  dir: "out" | "in";
  kind: TraceKind;
  /** out: our button or YouTube's own controls; in: how it arrived */
  origin: "app" | "youtube" | "broadcast" | "db" | "peer";
  /** wall-clock time, for display only */
  wall: number;
  /** out: input -> broadcast sent (ms) */
  inputToSend: number | null;
  /** out: sent -> this phone's player shows it (ms) */
  ownPlayer: number | null;
  /** network one way, from server-synchronised clocks (ms; includes the clocks' error) */
  net: number | null;
  /** receive -> first player command (ms) */
  engine: number | null;
  /** player command (or receipt) -> the player shows the state (ms) */
  player: number | null;
  /** out: input -> the other phone's player shows it (ms), once its report arrived */
  total: number | null;
  /**
   * ?sync=v2 only (absent otherwise): the sender started the room's timeline this many ms
   * after sending (H1; in: from the other phone's "lead" message). `net` already includes it.
   */
  lead?: number;
  /** what this phone's player was told and reported, until the next row (at most 15 s) */
  steps: DebugStep[];
}

/** One distance measurement between the two videos (one per answered ping). */
export interface OffsetSample {
  /** server-synchronised epoch ms when it was measured */
  srv: number;
  /** the room state this phone held (the row that started it has this eventId) */
  ev: string | null;
  /** the other phone's video minus this phone's (ms): + means the other phone is ahead */
  offset: number;
  /** round trip of this measurement (ms); while playing, the error is at most half of it */
  rtt: number;
  /** both phones playing, or both paused; null otherwise */
  mode: "playing" | "paused" | null;
  /** counts in the median: same video, same room state, no jump on this phone meanwhile */
  steady: boolean;
  /** why it does not count: states differ, another video or room state, or this player jumped */
  why: "states" | "video" | "event" | "jump" | null;
  /** this phone half way through the round trip, when the other phone read its own */
  me: { st: number; vt: number };
  partner: { st: number; vt: number; drift: number | null; p4: boolean | null };
  /** the tab that answered (its own random tag) */
  tab: string | null;
}

export interface OffsetSummary {
  /** the newest measurement, and the newest that counts */
  last: OffsetSample | null;
  lastSteady: OffsetSample | null;
  /** median of the steady measurements in that room state (ms), and how many */
  median: number | null;
  samples: number;
  /** worst-case error of that median (ms): half the round trip while playing, 0 when paused */
  bound: number | null;
  /** tabs that answered recently: more than one means another tab is open too */
  partnerTabs: number;
  /** P4 on the other phone, from its last answer */
  partnerP4: boolean | null;
}

/** Which start a phone uses (?debug=1): its own engine's, or what its last ping answer said. */
export interface SyncIdentity {
  /** "v2": the ?sync=v2 prototype; "p4" / "p4off": the default start with P4 on / off (?p4=0); null: not reported */
  mode: string | null;
  /** v2's revision (SYNC_V2.version); null outside v2 */
  ver: number | null;
  /** v2: the build's commit (7 characters), "" when the build does not know it; null outside v2 */
  build: string | null;
}

/**
 * Why the two phones' measurements cannot be compared: another mode (or P4 setting),
 * another v2 revision, another build, or the other phone does not say (an older build).
 */
export type SyncMismatch = "mode" | "version" | "build" | "unknown";

/** The two phones' starts compared; nothing before the other phone has answered. */
export function syncMismatch(mine: SyncIdentity, partner: SyncIdentity | null): SyncMismatch[] {
  if (!partner) return [];
  if (partner.mode === null) return ["unknown"];
  if (partner.mode !== mine.mode) return ["mode"];
  const out: SyncMismatch[] = [];
  if (partner.ver !== mine.ver) out.push("version");
  // a build that does not know its commit ("") cannot be told apart
  if (mine.build && partner.build && mine.build !== partner.build) out.push("build");
  return out;
}

export interface DebugSnapshot {
  rows: DebugRow[];
  rtt: { last: number | null; median: number | null; samples: number };
  /** the other phone answered a ping recently (it has ?debug=1 open too) */
  partnerDebug: boolean;
  /** this phone's engine, read whenever the log changes (at least at every ping) */
  engine: EngineDebugInfo | null;
  offset: OffsetSummary;
  /** which start each phone uses (mine: null until the engine can be read), and why they differ */
  sync: { mine: SyncIdentity | null; partner: SyncIdentity | null; mismatch: SyncMismatch[] };
  /**
   * ?sync=v2 only (R8, absent otherwise): how often YouTube said that the browser refused a start
   * (onAutoplayBlocked) since the log was last cleared; 0 does not prove that none was
   */
  blocked?: number;
}

const ID_MAX = 64;
const MAX_ROWS = 50;
const SHOWN_ROWS = 20;
const RTT_SAMPLES = 20;
/** player commands and states kept for the rows' step lists */
const MAX_STEPS = 400;
/** a row lists what happened until the next row, for at most this long (ms) */
const STEP_WINDOW_MS = 15_000;
const MAX_ROW_STEPS = 24;
/** a step read a moment before its row's own clock reading still belongs to it (ms) */
const EPS_MS = 1;
/** distance measurements kept (one per answered ping, every 2 s) */
const MAX_OFFSETS = 60;
/** newest steady measurements in the median */
const MEDIAN_OFFSETS = 15;
/** this player moved this much more (or less) than the time that passed: it jumped or stalled (s) */
const JUMP_S = 0.1;
/** answers whose tabs are counted */
const RECENT_TABS = 10;

const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= ID_MAX;
const isMs = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 600_000;
const isMsOrNull = (v: unknown): v is number | null => v === null || isMs(v);
const isIdOrNull = (v: unknown): v is string | null => v === null || isId(v);
const isTab = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9]{1,16}$/.test(v);
const isSyncName = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9]{1,8}$/.test(v);
const isVersion = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 1000;
const isBuild = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9._-]{0,16}$/.test(v);
/** a start lead (ms): at most SYNC_V2.maxLead, with room for rounding */
const isLead = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 5000;
const STATES = new Set<number>(Object.values(PS));

function parsePosition(v: unknown): PartnerPosition | null {
  if (!v || typeof v !== "object") return null;
  const p = v as Record<string, unknown>;
  const { vt, st, vid, ev, drift } = p;
  if (typeof vt !== "number" || !Number.isFinite(vt) || vt < 0 || vt > 1_000_000) return null;
  if (typeof st !== "number" || !STATES.has(st)) return null;
  if (!isIdOrNull(vid) || !isIdOrNull(ev) || !isMsOrNull(drift)) return null;
  return { vt, st, vid, ev, drift };
}

/** Validates a "dbg" broadcast; anything else is ignored. */
export function parseDebugMessage(p: unknown): DebugMessage | null {
  if (!p || typeof p !== "object") return null;
  const m = p as Record<string, unknown>;
  switch (m.t) {
    case "ping":
      return isId(m.id) && isId(m.from) ? { t: "ping", id: m.id, from: m.from } : null;
    case "pong": {
      if (!isId(m.id) || !isId(m.to)) return null;
      const out: PongMessage = { t: "pong", id: m.id, to: m.to };
      if (m.tab !== undefined) {
        if (!isTab(m.tab)) return null;
        out.tab = m.tab;
      }
      if (m.slot !== undefined) {
        if (!isId(m.slot)) return null;
        out.slot = m.slot;
      }
      if (m.p4 !== undefined) {
        if (typeof m.p4 !== "boolean") return null;
        out.p4 = m.p4;
      }
      if (m.sync !== undefined) {
        if (!isSyncName(m.sync)) return null;
        out.sync = m.sync;
      }
      if (m.ver !== undefined) {
        if (!isVersion(m.ver)) return null;
        out.ver = m.ver;
      }
      if (m.build !== undefined) {
        if (!isBuild(m.build)) return null;
        out.build = m.build;
      }
      if (m.pos !== undefined) {
        const pos = parsePosition(m.pos);
        if (!pos) return null;
        out.pos = pos;
      }
      return out;
    }
    case "report":
      return isId(m.to) && isId(m.eventId) && isMsOrNull(m.net) && isMsOrNull(m.engine) && isMsOrNull(m.player)
        ? { t: "report", to: m.to, eventId: m.eventId, net: m.net, engine: m.engine, player: m.player }
        : null;
    case "lead":
      return isId(m.from) && isId(m.eventId) && isLead(m.ms) ? { t: "lead", from: m.from, eventId: m.eventId, ms: m.ms } : null;
    default:
      return null;
  }
}

const round = (x: number) => Math.round(x * 10) / 10;
const r1 = (x: number | null) => (x === null ? null : round(x));
/** a share (0..1), fine enough for one second of a long film */
const share = (x: number | null) => (x === null ? null : Math.round(x * 1e5) / 1e5);
/** seconds to the millisecond */
const r3 = (x: number | null) => (x === null || !Number.isFinite(x) ? null : Math.round(x * 1000) / 1000);

/** ?sync=v2 (R1): a seek for the JSON (sinceMs: ms before playVideo or the copy; distS: how far it moved the player) */
const publicSeek = (k: SeekInfo | null) =>
  k ? { type: k.type, by: k.by, sinceMs: round(k.sinceMs), distS: r3(k.dist) } : null;

/** The YouTube IFrame API call behind each player command (YouTube is the only player in phase 1). */
const CALL_NAME: Record<PlayerCall, string> = {
  load: "loadVideoById",
  cue: "cueVideoById",
  play: "playVideo",
  pause: "pauseVideo",
  seek: "seekTo",
};

const CALL_NAMES = new Set(Object.values(CALL_NAME));

/** R8 (?sync=v2): steps that are neither a command nor a state of the player, but may explain one */
const BLOCKED = "onAutoplayBlocked";
const HIDDEN = "PAGE_HIDDEN";
const VISIBLE = "PAGE_VISIBLE";
const EVENT_NAMES = new Set([BLOCKED, HIDDEN, VISIBLE]);

/** A step that is a command given to the player (the others are states it reported). */
export function isCallStep(what: string): boolean {
  return CALL_NAMES.has(what);
}

const STATE_NAME: Record<number, string> = {
  [PS.UNSTARTED]: "UNSTARTED",
  [PS.ENDED]: "ENDED",
  [PS.PLAYING]: "PLAYING",
  [PS.PAUSED]: "PAUSED",
  [PS.BUFFERING]: "BUFFERING",
  [PS.CUED]: "CUED",
};

/** YouTube's name for a player state. */
export function stateName(st: number | null): string {
  if (st === null) return "—";
  return STATE_NAME[st] ?? `STATE ${st}`;
}

/** A random tag for this page load: unrelated to the device id, safe to copy into a report. */
function randomTag(): string {
  const b = new Uint8Array(4);
  const c = globalThis.crypto;
  if (c && typeof c.getRandomValues === "function") c.getRandomValues(b);
  else for (let i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

interface RowState extends Omit<DebugRow, "steps"> {
  /** where the row starts on the monotonic clock (out: the input, in: the receipt) */
  anchor: number;
  sendMono?: number;
  recvMono?: number;
  cmdMono?: number;
  /** in: the device to report back to */
  from?: string;
}

interface StepState {
  mono: number;
  srv: number;
  what: string;
  t: number | null;
  cur: number | null;
  room: number | null;
  why?: CallReason;
}

/**
 * One-way network time (ms). `net` keeps the raw `recvNow - at` (the other phone reports
 * that); a v2 play's `at` lies `lead` ms after its send (H1), so that is added back.
 */
function netOf(net: number | null, lead: number | undefined): number | null {
  return net === null || lead === undefined ? net : round(net + lead);
}

/** The row without this device's private bookkeeping (monotonic times, device ids). */
function publicRow(r: RowState, steps: DebugStep[]): DebugRow {
  return {
    eventId: r.eventId,
    dir: r.dir,
    kind: r.kind,
    origin: r.origin,
    wall: r.wall,
    inputToSend: r.inputToSend,
    ownPlayer: r.ownPlayer,
    net: netOf(r.net, r.lead),
    engine: r.engine,
    player: r.player,
    total: r.total,
    ...(r.lead !== undefined ? { lead: r.lead } : {}),
    steps,
  };
}

export interface DebugLogOptions {
  device: string;
  slot: string;
  send: (m: DebugMessage) => void;
  /** monotonic ms; must be the engine's clock (performance.now by default) */
  mono?: () => number;
  wall?: () => number;
  /** server-synchronised epoch ms (the engine's clock), so steps line up across phones; wall() if left out */
  srv?: () => number;
  /** reads this phone's player and engine; left out, no positions are measured or sent */
  probe?: () => EngineDebugInfo | null;
  /** random tag of this page load, copied into the JSON to pair the two phones' copies */
  tab?: string;
  /** ?sync=v2: the build's commit, sent with the ping answers so that different builds show */
  build?: string;
  newId: () => string;
}

export class DebugLog {
  /** this page load's tag (not the device id): the other phone's copy lists it in partnerTabs */
  readonly tab: string;
  private rows: RowState[] = [];
  private steps: StepState[] = [];
  /** steps that no longer fit (the oldest go first) */
  private dropped = 0;
  /** R8 (?sync=v2): onAutoplayBlocked events since the log was cleared */
  private blocked = 0;
  private rtts: number[] = [];
  private offsets: OffsetSample[] = [];
  private pings = new Map<string, { mono: number; me: EngineDebugInfo | null }>();
  private lastPong = -Infinity;
  private recentTabs: string[] = [];
  private seenTabs = new Set<string>();
  private partnerP4: boolean | null = null;
  /** the other phone's start, from its last answer */
  private partnerSync: SyncIdentity | null = null;
  /** ?sync=v2: the other phone's start leads by eventId ("lead" messages), until its row exists */
  private leads = new Map<string, number>();
  private snap: DebugSnapshot;
  private listeners = new Set<() => void>();

  constructor(private readonly o: DebugLogOptions) {
    this.tab = o.tab ?? randomTag();
    this.snap = {
      rows: [],
      rtt: { last: null, median: null, samples: 0 },
      partnerDebug: false,
      engine: null,
      offset: { last: null, lastSteady: null, median: null, samples: 0, bound: null, partnerTabs: 0, partnerP4: null },
      sync: { mine: null, partner: null, mismatch: [] },
    };
  }

  private mono(): number {
    return this.o.mono ? this.o.mono() : performance.now();
  }

  private wall(): number {
    return this.o.wall ? this.o.wall() : Date.now();
  }

  private srv(): number {
    return this.o.srv ? this.o.srv() : this.wall();
  }

  private probe(): EngineDebugInfo | null {
    return this.o.probe ? this.o.probe() : null;
  }

  /** this phone's start, read from its engine */
  private mine(e: EngineDebugInfo | null): SyncIdentity | null {
    if (!e) return null;
    if (e.v2) return { mode: "v2", ver: e.v2.version, build: this.o.build ?? "" };
    return { mode: e.startComp ? "p4" : "p4off", ver: null, build: null };
  }

  // ------------------------------------------------------------- store API
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): DebugSnapshot => this.snap;

  private changed(): void {
    const last = this.rtts.length ? this.rtts[this.rtts.length - 1] : null;
    const anchors = this.anchors();
    const engine = this.probe();
    const mine = this.mine(engine);
    this.snap = {
      rows: this.rows
        .slice(-SHOWN_ROWS)
        .reverse()
        .map((r) => publicRow(r, this.stepsOf(r, anchors))),
      rtt: { last, median: median(this.rtts), samples: this.rtts.length },
      partnerDebug: this.mono() - this.lastPong < 6000,
      engine,
      offset: this.offsetSummary(),
      sync: { mine, partner: this.partnerSync, mismatch: mine ? syncMismatch(mine, this.partnerSync) : [] },
      ...(engine?.v2 ? { blocked: this.blocked } : {}),
    };
    this.listeners.forEach((fn) => fn());
  }

  clear(): void {
    this.rows = [];
    this.steps = [];
    this.dropped = this.blocked = 0;
    this.rtts = [];
    this.offsets = [];
    this.changed();
  }

  /** Everything measured so far, to paste into a report. */
  toJSON() {
    const eng = this.probe();
    const anchors = this.anchors();
    const v2 = eng?.v2;
    const mine = this.mine(eng);
    return {
      app: "zy-debug",
      version: 2,
      createdAt: new Date(this.wall()).toISOString(),
      slot: this.o.slot,
      /** pairs this copy with the other phone's: there it is listed in partnerTabs */
      tab: this.tab,
      partnerTabs: [...this.seenTabs],
      userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "",
      p4: eng ? eng.startComp : null,
      engine: eng
        ? {
            st: stateName(eng.st),
            startLeadMs: round(eng.startLead * 1000),
            seekLeadMs: round(eng.seekLead * 1000),
            lastDriftMs: eng.lastDrift === null ? null : round(eng.lastDrift * 1000),
            corrections: eng.corrections,
          }
        : null,
      // ?sync=v2 only: the prototype's learned start latencies and its last decision
      ...(v2
        ? {
            sync: "v2",
            build: this.o.build ?? "",
            v2: {
              version: v2.version,
              thresholdMs: round(v2.threshold * 1000),
              leadsMs: {
                cold: round(v2.leads.cold * 1000),
                resume: round(v2.leads.resume * 1000),
                resumeSeek: round(v2.leads.resumeSeek * 1000),
                afterSeek: round(v2.leads.afterSeek * 1000),
              },
              // what is planned with until a kind has a sample that counts. cold: on trial, for a video's first
              // start only; coldAgain: a cued or ended video that this player had been told to play before
              priorsMs: {
                cold: round(v2.prior.cold * 1000),
                coldAgain: round(v2.prior.coldAgain * 1000),
                resume: round(v2.prior.resume * 1000),
                resumeSeek: round(v2.prior.resumeSeek * 1000),
                afterSeek: round(v2.prior.afterSeek * 1000),
              },
              samples: { ...v2.samples },
              // R7: resume samples so slow that they do not count until there are three
              held: v2.held,
              // a start from the end of the video is learned apart from the cold ones (priorsMs.coldAgain until a sample counts)
              replay: { leadMs: round(v2.replay.lead * 1000), samples: v2.replay.samples, held: v2.replay.held },
              last: v2.last
                ? {
                    by: v2.last.by,
                    kind: v2.last.kind,
                    seekTo: r3(v2.last.seekTo),
                    missMs: v2.last.miss === null ? null : round(v2.last.miss * 1000),
                    leadMs: round(v2.last.lead * 1000),
                  }
                : null,
              // R1: the learned window and the starts after a seek it was learned from
              window: {
                ms: round(v2.window.ms),
                obs: v2.window.obs.map((o) => ({ gapMs: round(o.gapMs), slow: o.slow })),
              },
              lastSeek: publicSeek(v2.seek),
              // R3: each start: its class, playVideo -> PLAYING, the seek before it and the pool it taught
              starts: v2.starts.map((r) => ({
                at: r.at,
                by: r.by,
                eventId: r.eventId,
                kind: r.kind,
                // R8: the player just before the start's own commands (t null: YouTube gave no time)
                from: { state: stateName(r.st), t: r3(r.t) },
                seekTo: r3(r.seekTo),
                lastSeek: publicSeek(r.seek),
                windowMs: round(r.windowMs),
                leadMs: round(r.lead * 1000),
                resumeMs: round(r.resume * 1000),
                // the start's (first) playVideo -> PLAYING, also where it was given again on the way: its end stays
                // "retry" and it teaches nothing; retriesMs: when it was given again, from the same moment
                playingMs: r1(r.ms ?? r.shown),
                retriesMs: r.retries.map(round),
                slow: r.slow,
                pool: r.pool,
                // why a start that did show PLAYING taught nothing (StartSkip); null: it did teach, or did not show it (see end)
                notLearned: r.skipped,
                // only there for a start from the end of the video: playVideo -> when it really played, which is what
                // it teaches (YouTube says PLAYING, playingMs, long before); null: not measured
                ...(r.settled === undefined ? {} : { settledMs: r1(r.settled) }),
                end: r.end,
                blockedMs: r.blocked === null ? null : round(r.blocked),
                // R5: the sender's start as it was told here; how much later than planned the sender (own: this
                // phone) was when it could be measured (+ later); how far this phone was from that start once both
                // went by it (+ ahead), whether it was moved, how long that stopped it and how far off it was then;
                // own: whether the other phone has said that it goes by it
                sender: r.sender
                  ? {
                      kind: r.sender.kind,
                      leadMs: round(r.sender.lead),
                      learned: r.sender.learned,
                      // its player stood at the end of the video
                      ...(r.sender.replay ? { replay: true } : {}),
                    }
                  : null,
                lateMs: r.late === null ? null : round(r.late),
                offMs: r.off === null ? null : round(r.off * 1000),
                aligned: r.aligned,
                stopMs: r.stop === null ? null : round(r.stop),
                leftMs: r.left === null ? null : round(r.left * 1000),
                agreed: r.agreed,
                // read at playVideo, at every check (tick) of the engine until PLAYING (none while the page was hidden,
                // nor after ten seconds), and then: when (ms since that playVideo), getVideoLoadedFraction() then, and
                // how much later than planned the check ran, at least. null: the player gave no number; no check took
                // this reading, or its planned time is not known. The reading at a time of retriesMs was taken just
                // before that further playVideo. At the video's beginning YouTube says 0 until it plays, whatever is
                // loaded (so measured on a computer)
                progress: r.readings.map((x) => ({
                  atMs: round(x.ms),
                  loadedFraction: share(x.loaded),
                  tickDelayMs: r1(x.tickDelay),
                })),
              })),
              // R5: whether the newest of them is the start this phone is in now (one made by the tick has no record);
              // how often this phone was moved to the measured start, and how far ahead that aims now
              current: v2.current,
              aligns: v2.aligns,
              alignLeadMs: round(v2.alignLead * 1000),
              // R8: what YouTube said about autoplay since the log was cleared. It is never "allowed": a player may
              // refuse without saying so
              autoplay: {
                blockedEvents: this.blocked,
                verdict: this.blocked > 0 ? "blocked" : "unknown",
                note: "onAutoplayBlocked olayının gelmemesi, otomatik oynatmanın engellenmediğini kanıtlamaz. Sayaç son “Temizle”den beri gelenleri sayar.",
              },
              // R8: every command with its reason, what YouTube said about autoplay and when the page was away
              // (a start or a seek over that measures no player); the rows list only what came within their 15 s.
              // ms: this phone's own clock, for the time between two entries (srv is set anew now and then)
              log: this.steps
                .filter((s) => isCallStep(s.what) || EVENT_NAMES.has(s.what))
                .map((s) => ({
                  ms: Math.round(s.mono),
                  srv: Math.round(s.srv),
                  what: s.what,
                  t: s.t,
                  cur: s.cur,
                  room: s.room,
                  ...(s.why ? { why: s.why } : {}),
                })),
              // how many of the oldest steps (commands, states, events) no longer fitted: 0: the log is complete
              stepsDropped: this.dropped,
            },
          }
        : {}),
      // whenever either phone runs v2: what the other phone said, and why they differ
      ...(v2 || this.partnerSync?.mode === "v2"
        ? {
            partnerSync: this.partnerSync ? { ...this.partnerSync } : null,
            syncMismatch: mine ? syncMismatch(mine, this.partnerSync) : [],
          }
        : {}),
      rttMs: [...this.rtts],
      offsets: this.offsets.map((s) => ({ ...s, me: { ...s.me }, partner: { ...s.partner } })),
      rows: this.rows.map((r) => publicRow(r, this.stepsOf(r, anchors))),
    };
  }

  // ----------------------------------------------------------- engine side
  private row(eventId: string): RowState | undefined {
    for (let i = this.rows.length - 1; i >= 0; i--) if (this.rows[i].eventId === eventId) return this.rows[i];
    return undefined;
  }

  private add(r: RowState): void {
    this.rows.push(r);
    if (this.rows.length > MAX_ROWS) this.rows.splice(0, this.rows.length - MAX_ROWS);
  }

  private report(r: RowState): void {
    if (r.dir !== "in" || r.origin !== "broadcast" || !r.from) return;
    this.o.send({ t: "report", to: r.from, eventId: r.eventId, net: r.net, engine: r.engine, player: r.player });
  }

  /** where the rows start, in time order */
  private anchors(): number[] {
    return [...new Set(this.rows.map((r) => r.anchor))].sort((a, b) => a - b);
  }

  /**
   * The steps between a row's start and the next row's (at most 15 s). Steps are kept
   * apart from the rows, so a row made later still gets them: a pause on YouTube's
   * controls is sent 400 ms after its PAUSED, and starts at that PAUSED.
   */
  private stepsOf(r: RowState, anchors: number[]): DebugStep[] {
    let end = r.anchor + STEP_WINDOW_MS;
    for (const a of anchors) {
      if (a > r.anchor) {
        end = Math.min(end, a - EPS_MS);
        break;
      }
    }
    const start = r.anchor - EPS_MS;
    const out: DebugStep[] = [];
    let n = 0; // R8: what is neither a command nor a state takes no place from them
    for (const s of this.steps) {
      if (s.mono < start || s.mono >= end) continue;
      if (!EVENT_NAMES.has(s.what)) n++;
      out.push({
        dt: round(s.mono - r.anchor),
        srv: Math.round(s.srv),
        what: s.what,
        t: s.t,
        cur: s.cur,
        room: s.room,
        ...(s.why ? { why: s.why } : {}),
      });
      if (n >= MAX_ROW_STEPS) break;
    }
    return out;
  }

  private step(s: StepState): void {
    this.steps.push(s);
    const over = this.steps.length - MAX_STEPS;
    if (over <= 0) return;
    this.steps.splice(0, over);
    this.dropped += over;
  }

  /** The page went to the background or came back (R8: recorded in ?sync=v2 only). */
  onPage(hidden: boolean): void {
    const e = this.probe();
    if (!e?.v2) return;
    this.step({ mono: this.mono(), srv: this.srv(), what: hidden ? HIDDEN : VISIBLE, t: null, cur: r3(e.vt), room: r3(e.room) });
    this.changed();
  }

  onTrace = (e: TraceEvent): void => {
    if (e.type === "sent") {
      this.add({
        eventId: e.eventId,
        dir: "out",
        kind: e.kind,
        origin: e.origin,
        wall: this.wall(),
        inputToSend: round(e.sendMono - e.inputMono),
        ownPlayer: null,
        net: null,
        engine: null,
        player: null,
        total: null,
        anchor: e.inputMono,
        sendMono: e.sendMono,
        ...(e.lead !== undefined ? { lead: e.lead } : {}),
      });
      // v2: the other phone adds this back to its network time (its `at` lies ahead of the send)
      if (e.lead !== undefined) this.o.send({ t: "lead", from: this.o.device, eventId: e.eventId, ms: e.lead });
    } else if (e.type === "received") {
      const live = e.source === "broadcast";
      this.add({
        eventId: e.eventId,
        dir: "in",
        kind: e.kind,
        origin: e.source,
        wall: this.wall(),
        inputToSend: null,
        ownPlayer: null,
        // a database copy can be minutes old: that is not network time
        net: live ? round(e.recvNow - e.at) : null,
        engine: null,
        player: null,
        total: null,
        anchor: e.recvMono,
        recvMono: e.recvMono,
        from: e.from,
        ...(live && this.leads.has(e.eventId) ? { lead: this.leads.get(e.eventId) } : {}),
      });
      this.report(this.rows[this.rows.length - 1]);
    } else if (e.type === "call" || e.type === "state" || e.type === "blocked") {
      if (e.type === "blocked") this.blocked++;
      this.step({
        mono: e.mono,
        srv: this.srv(),
        what: e.type === "call" ? CALL_NAME[e.cmd] : e.type === "state" ? stateName(e.state) : BLOCKED,
        t: e.type === "call" ? r3(e.t) : null,
        cur: r3(e.cur),
        room: r3(e.room),
        ...(e.type === "call" && e.why ? { why: e.why } : {}),
      });
    } else {
      const r = this.row(e.eventId);
      if (!r) return;
      if (e.type === "command") {
        if (r.recvMono === undefined) return;
        r.cmdMono = e.mono;
        r.engine = round(e.mono - r.recvMono);
      } else if (r.dir === "out") {
        if (r.sendMono !== undefined) r.ownPlayer = round(e.mono - r.sendMono);
      } else {
        const from = r.cmdMono ?? r.recvMono;
        if (from !== undefined) r.player = round(e.mono - from);
      }
      this.report(r);
    }
    this.changed();
  };

  // ---------------------------------------------------------- channel side
  /** Sends a ping; the other phone answers only when it has ?debug=1 open too. */
  ping(): void {
    const id = this.o.newId();
    this.pings.set(id, { mono: this.mono(), me: this.probe() });
    if (this.pings.size > 10) this.pings.delete(this.pings.keys().next().value as string);
    this.o.send({ t: "ping", id, from: this.o.device });
    this.changed();
  }

  /**
   * The answer to a ping carries this phone's P4 setting and where its video is right now;
   * in ?sync=v2 also the prototype's revision and the build, so the other phone can tell.
   */
  private pong(id: string, to: string): PongMessage {
    const m: PongMessage = { t: "pong", id, to, tab: this.tab, slot: this.o.slot };
    const me = this.probe();
    if (me) m.p4 = me.startComp;
    if (me?.v2) {
      m.sync = "v2";
      m.ver = me.v2.version;
      m.build = this.o.build ?? "";
    }
    if (me && me.vt !== null && me.st !== null && Number.isFinite(me.vt)) {
      m.pos = {
        vt: r3(Math.max(0, me.vt)) ?? 0,
        st: me.st,
        vid: me.vid,
        ev: me.ev,
        drift: me.lastDrift === null || !Number.isFinite(me.lastDrift) ? null : round(me.lastDrift * 1000),
      };
    }
    return m;
  }

  /**
   * The other phone read its video when our ping arrived. With the same delay each
   * way, that was half way through the round trip, so it is compared with where our
   * video was half way through: no clock is involved. While playing, the error is at
   * most half the round trip (all of the delay on one way); when paused, there is none.
   */
  private measure(
    pos: PartnerPosition,
    p4: boolean | null,
    tab: string | null,
    before: EngineDebugInfo | null,
    rtt: number,
  ): void {
    const after = this.probe();
    if (!before || !after || before.vt === null || after.vt === null || before.st === null || after.st === null) return;
    const advance = after.vt - before.vt;
    const mine = (before.vt + after.vt) / 2;
    let mode: OffsetSample["mode"] = null;
    let why: OffsetSample["why"] = null;
    if (before.st === PS.PLAYING && after.st === PS.PLAYING && pos.st === PS.PLAYING) {
      mode = "playing";
      if (Math.abs(advance - rtt / 1000) > JUMP_S) why = "jump";
    } else if (before.st === PS.PAUSED && after.st === PS.PAUSED && pos.st === PS.PAUSED) {
      mode = "paused";
      if (Math.abs(advance) > JUMP_S) why = "jump";
    } else {
      why = "states";
    }
    const sameVideo = before.vid !== null && before.vid === after.vid && before.vid === pos.vid;
    const sameEvent = before.ev !== null && before.ev === after.ev && before.ev === pos.ev;
    if (!why && !sameVideo) why = "video";
    if (!why && !sameEvent) why = "event";
    this.offsets.push({
      srv: Math.round(this.srv()),
      ev: before.ev,
      offset: round((pos.vt - mine) * 1000),
      rtt: round(rtt),
      mode,
      steady: why === null,
      why,
      me: { st: after.st, vt: r3(mine) ?? 0 },
      partner: { st: pos.st, vt: pos.vt, drift: pos.drift, p4 },
      tab,
    });
    if (this.offsets.length > MAX_OFFSETS) this.offsets.shift();
  }

  private offsetSummary(): OffsetSummary {
    const all = this.offsets;
    const last = all.length ? all[all.length - 1] : null;
    let lastSteady: OffsetSample | null = null;
    for (let i = all.length - 1; i >= 0 && !lastSteady; i--) if (all[i].steady) lastSteady = all[i];
    let med: number | null = null;
    let samples = 0;
    let bound: number | null = null;
    if (lastSteady) {
      const ref = lastSteady;
      const same = all.filter((s) => s.steady && s.ev === ref.ev && s.mode === ref.mode).slice(-MEDIAN_OFFSETS);
      const m = median(same.map((s) => s.offset));
      med = m === null ? null : round(m);
      samples = same.length;
      const rtt = median(same.map((s) => s.rtt));
      bound = ref.mode === "playing" && rtt !== null ? round(rtt / 2) : 0;
    }
    return {
      last,
      lastSteady,
      median: med,
      samples,
      bound,
      partnerTabs: new Set(this.recentTabs).size,
      partnerP4: this.partnerP4,
    };
  }

  onMessage = (payload: unknown): void => {
    const m = parseDebugMessage(payload);
    if (!m) return;
    if (m.t === "ping") {
      if (m.from !== this.o.device) this.o.send(this.pong(m.id, m.from));
      return;
    }
    if (m.t === "lead") {
      if (m.from === this.o.device) return;
      // the play may arrive before or after this message: keep it for the row
      this.leads.set(m.eventId, m.ms);
      if (this.leads.size > 20) this.leads.delete(this.leads.keys().next().value as string);
      const r = this.row(m.eventId);
      if (r && r.dir === "in" && r.origin === "broadcast" && r.lead === undefined) {
        r.lead = m.ms;
        this.changed();
      }
      return;
    }
    if (m.to !== this.o.device) return;
    if (m.t === "pong") {
      // another tab of this same person answered: that is not the other phone
      if (m.slot !== undefined && m.slot === this.o.slot) return;
      const sent = this.pings.get(m.id);
      if (sent === undefined) return;
      this.pings.delete(m.id);
      const now = this.mono();
      const rtt = now - sent.mono;
      this.rtts.push(round(rtt));
      if (this.rtts.length > RTT_SAMPLES) this.rtts.shift();
      this.lastPong = now;
      if (m.tab !== undefined) {
        this.recentTabs.push(m.tab);
        if (this.recentTabs.length > RECENT_TABS) this.recentTabs.shift();
        if (this.seenTabs.size < 8) this.seenTabs.add(m.tab);
      }
      if (m.p4 !== undefined) this.partnerP4 = m.p4;
      this.partnerSync = {
        mode: m.sync ?? (m.p4 === undefined ? null : m.p4 ? "p4" : "p4off"),
        ver: m.ver ?? null,
        build: m.build ?? null,
      };
      if (m.pos) this.measure(m.pos, m.p4 ?? null, m.tab ?? null, sent.me, rtt);
    } else {
      const r = this.row(m.eventId);
      if (!r || r.dir !== "out") return;
      r.net = m.net;
      r.engine = m.engine;
      r.player = m.player;
      // v2: the reported network time is measured against our `at`, which lies `lead` after the send
      const net = netOf(m.net, r.lead);
      r.total =
        r.inputToSend !== null && net !== null && m.engine !== null && m.player !== null
          ? round(r.inputToSend + net + m.engine + m.player)
          : null;
    }
    this.changed();
  };
}

/**
 * ?debug=1 turns the measurements on; only with it, ?p4=0 turns P4 off on this phone
 * to compare (P4 stays on otherwise), and ?sync=v2 turns on the start prototype
 * (SYNC_V2) in place of P4 (`sync` is left out otherwise). Browser only: on the server
 * nothing is on.
 */
export function debugSettings(search?: string): { debug: boolean; p4: boolean; sync?: "v2" } {
  try {
    const q = new URLSearchParams(search ?? (typeof window === "undefined" ? "" : window.location.search));
    const debug = q.get("debug") === "1";
    return { debug, p4: !(debug && q.get("p4") === "0"), ...(debug && q.get("sync") === "v2" ? { sync: "v2" as const } : {}) };
  } catch {
    return { debug: false, p4: true };
  }
}
