/**
 * SyncEngine — keeps one local YouTube player on a shared timeline.
 *
 * Model: the room has ONE shared PlaybackState (video, playing, position at a
 * server-synchronised instant). Every user action produces a brand-new state
 * with a unique eventId; the newest state (by timestamp, then eventId) wins
 * everywhere (last-writer-wins), so both phones always converge.
 *
 * Echo / loop prevention:
 *  - every event carries a unique id; ids already seen are dropped,
 *  - events from this device are dropped,
 *  - after the engine itself moves the player (remote apply, drift fix)
 *    player callbacks are ignored for a short "suppression" window; during
 *    it only a jump AWAY from the room's position counts (the user scrubbing
 *    meanwhile), because the engine's own seeks always land on the room's
 *    position. While a new video loads, even that is ignored,
 *  - player callbacks are only treated as user intent when they CONTRADICT
 *    the shared state (e.g. PAUSED while the room is playing).
 *
 * The engine is framework-free and talks to the player through PlayerAdapter,
 * so it is unit-tested with a fake player.
 */

export const PS = {
  UNSTARTED: -1,
  ENDED: 0,
  PLAYING: 1,
  PAUSED: 2,
  BUFFERING: 3,
  CUED: 5,
} as const;

export interface PlayerAdapter {
  ready(): boolean;
  /** autoplay=false -> cue only. */
  loadVideo(id: string, start: number, autoplay: boolean): void;
  play(): void;
  pause(): void;
  seek(t: number): void;
  currentTime(): number;
  duration(): number;
  state(): number;
  videoId(): string | null;
}

export interface PlaybackState {
  videoId: string | null;
  playing: boolean;
  /** seconds */
  pos: number;
  /** server-synchronised epoch ms at which `pos` was true */
  at: number;
  eventId: string;
  /** seat of the author ("yigit" | "zumra"), informational */
  by: string;
  /** tab id of the author, used to drop our own echoes */
  device: string;
}

export interface EngineSnapshot {
  shared: PlaybackState | null;
  /** a ready player is attached: our controls work only then */
  ready: boolean;
  needsTap: boolean;
  unlockTried: boolean;
  lastDrift: number | null;
  corrections: number;
}

export interface EngineOptions {
  device: string;
  slot: string;
  /** server-synchronised epoch ms */
  now: () => number;
  /** monotonic ms, defaults to performance.now */
  mono?: () => number;
  newId: () => string;
  publish: (s: PlaybackState) => void;
  onChange?: (snap: EngineSnapshot) => void;
  /** true while the page is in the background */
  hidden?: () => boolean;
  /** one-shot timer (defaults to setTimeout); used to confirm a YouTube-controls pause on time */
  schedule?: (fn: () => void, ms: number) => void;
  /** ?debug=1 only: measurement points of each command (left out, nothing is measured) */
  trace?: (e: TraceEvent) => void;
  /** P4 for this engine; left out, LATENCY.startComp decides (?debug=1&p4=0 passes false to compare) */
  startComp?: boolean;
  /** ?debug=1&sync=v2 only: the v2 start prototype (SYNC_V2) instead of P4; left out, off */
  syncV2?: boolean;
}

/** ?debug=1: what this phone's player shows and what the engine has learned. */
export interface EngineDebugInfo {
  /** the player's time (s), state and video; null until a player is ready */
  vt: number | null;
  st: number | null;
  vid: string | null;
  /** the room state this phone holds, and where its timeline is now (s) */
  ev: string | null;
  room: number | null;
  /** P4 (start compensation) is on for this engine */
  startComp: boolean;
  /** learned latencies (s): play -> PLAYING (P4) and seek while playing -> PLAYING (P3a) */
  startLead: number;
  seekLead: number;
  /** player minus the room's timeline at the last check while playing (s); null when paused */
  lastDrift: number | null;
  corrections: number;
  /** ?debug=1&sync=v2 only (absent otherwise): the v2 start prototype's learned latencies and last decision */
  v2?: SyncV2Info;
}

/** ?debug=1&sync=v2: the three kinds of start whose latencies are learned apart (H3). */
export type StartKind = "cold" | "resume" | "resumeSeek";

/** A start latency per kind (s). */
export type StartLeads = Record<StartKind, number>;

/** How a player that is not moving is started for a playing room (H2). */
export interface StartPlan {
  kind: StartKind;
  /** where the player is sent before playVideo (s); null: it is just started */
  seekTo: number | null;
  /** predicted player minus room at PLAYING without a seek (s); null for a cold start, which is always placed */
  miss: number | null;
}

/** A start this phone made (?debug=1&sync=v2), for the panel. */
export interface StartDecision extends StartPlan {
  /** own: our Play button; remote: the room's play applied to this player */
  by: "own" | "remote";
  /** the start latency it assumed (s): own: how far ahead the room's timeline was started; remote: the prediction's horizon */
  lead: number;
}

export interface SyncV2Info {
  /** prototype revision (SYNC_V2.version): the two phones' panels compare it */
  version: number;
  /** predicted misses up to this are left alone (s) */
  threshold: number;
  /** learned start latencies (s), the prior until a kind has a sample */
  leads: StartLeads;
  /** samples behind each latency (newest SYNC_V2.samples) */
  samples: Record<StartKind, number>;
  last: StartDecision | null;
}

/** What a state change did, for the ?debug=1 measurements. */
export type TraceKind = "play" | "pause" | "seek" | "video";

/** A command given to the player (?debug=1): load starts playback, cue does not. */
export type PlayerCall = "load" | "cue" | "play" | "pause" | "seek";

/**
 * Measurement points for ?debug=1. `*Mono` values are this device's monotonic ms;
 * `at` and `recvNow` are server-synchronised epoch ms, comparable across phones.
 */
export type TraceEvent =
  | {
      type: "sent";
      eventId: string;
      kind: TraceKind;
      origin: "app" | "youtube";
      inputMono: number;
      sendMono: number;
      /**
       * ?debug=1&sync=v2 only (absent otherwise): the room's timeline was started this many
       * ms after the send (H1), so the other phone's network time is its `recvNow - at` plus this.
       */
      lead?: number;
    }
  | {
      type: "received";
      eventId: string;
      kind: TraceKind;
      source: "broadcast" | "db" | "peer";
      /** the sender's device id */
      from: string;
      at: number;
      recvNow: number;
      recvMono: number;
    }
  | { type: "command"; eventId: string; cmd: "load" | "play" | "pause" | "seek"; mono: number }
  | { type: "effect"; eventId: string; state: number; mono: number }
  /**
   * Every command given to the player. `t`: where a seek or load goes (s); `cur`: the
   * player's time just before it; `room`: where the room's timeline is at that moment.
   */
  | { type: "call"; cmd: PlayerCall; t: number | null; cur: number | null; room: number | null; mono: number }
  /** Every state the player reports (BUFFERING, PLAYING, PAUSED, ...), with the same positions. */
  | { type: "state"; state: number; cur: number | null; room: number | null; mono: number };

function traceKind(prev: PlaybackState | null, s: PlaybackState): TraceKind {
  if (!prev || prev.videoId !== s.videoId) return "video";
  if (prev.playing !== s.playing) return s.playing ? "play" : "pause";
  return "seek";
}

export const TUNING = {
  /** seconds of disagreement tolerated before a playing player is re-seeked */
  driftMax: 1.0,
  /** consecutive drifting ticks before correcting (filters buffering hiccups) */
  driftStrikes: 2,
  /** jump between two samples (beyond normal progress) that means "user scrubbed" */
  jump: 1.25,
  /** a user seek must land at least this far from where the room is */
  seekAway: 1.5,
  suppressMs: 1200,
  loadSuppressMs: 2500,
  /** how long a PAUSED must persist before it is broadcast (filters seek glitches, backgrounding) */
  pauseConfirmMs: 400,
  /** autoplay attempts before asking the user to tap */
  playAttempts: 2,
} as const;

/**
 * Latency fixes. Each sits behind a switch so it can be measured on its own (?debug=1)
 * and turned off if a real phone disagrees. The tighter drift correction (P3b) stays
 * off until it is measured on the phones: every extra seek is a short rebuffer.
 */
export const LATENCY = {
  /** P1: a BUFFERING the user started on YouTube's controls is not paused by tick() */
  playCandidate: true,
  /** P2: confirm a YouTube-controls pause with its own timer, not on the next 250 ms tick */
  preciseTimer: true,
  /** P3a: seeks on a playing player aim ahead by the learned rebuffer time (no extra seeks) */
  seekLead: true,
  /** P3b: tighter drift correction (extra seeks: each one is a short rebuffer). Off: optional */
  drift: false,
  driftMax: 0.5,
  driftStrikes: 4,
  driftCooldownMs: 8000,
  /** P4: resume ahead by the learned start latency, so the player starts on the timeline */
  startComp: true,
  /** P5: a paused player is moved onto the room's position when off by more than this (was 0.3 s) */
  pausedAlign: 0.1,
};

/**
 * ?debug=1&sync=v2 only: the start prototype that replaces P4 there (H1 + H2 + H3).
 * Off everywhere else; the default start (P4) is unchanged.
 *  - H3: the start latency is learned apart for a cold start (cued or ended player:
 *    seek + play), a resume without a seek and a resume with one, from the newest samples.
 *  - H1: our Play starts the room's timeline that far ahead (w = 0: nobody waits), so a
 *    plain resume needs no seek on this phone.
 *  - H2: the other phone seeks only when its player would start more than
 *    `startThreshold` away from the room's timeline.
 */
export const SYNC_V2 = {
  /** prototype revision: the two phones' panels compare it */
  version: 1,
  /** H2: a predicted start error up to this is left alone (s) */
  startThreshold: 0.3,
  /** H3: start latencies (s) until a kind has its own samples (from the iPhone measurements) */
  prior: { cold: 0.8, resume: 0.25, resumeSeek: 0.75 },
  /** H3: the median of the newest this many samples of a kind (one outlier cannot move it far) */
  samples: 5,
  /** H1: the room's timeline is started at most this far ahead of our Play (s) */
  maxLead: 2.5,
} as const;

export function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** H3 (?debug=1&sync=v2): one kind of start's latency, the median of its newest samples. */
export class StartEstimate {
  private xs: number[] = [];

  constructor(private readonly prior: number) {}

  /** one measured start (ms); implausible samples are ignored, as in P3/P4 */
  add(ms: number): void {
    if (!(ms > 20 && ms < 2500)) return;
    this.xs.push(ms / 1000);
    if (this.xs.length > SYNC_V2.samples) this.xs.shift();
  }

  get count(): number {
    return this.xs.length;
  }

  /** seconds: the prior until there is a sample */
  value(): number {
    return median(this.xs) ?? this.prior;
  }
}

/**
 * H2 (?debug=1&sync=v2): how to start a player that is not moving for a playing room.
 * A paused player is expected to show PLAYING `lead.resume` s after playVideo, at the time
 * it shows now. It is just started when that lands within `threshold` of the room's
 * timeline; otherwise it is first sent to where the room will be after a resume with a
 * seek (`lead.resumeSeek`). Any other player (cued, ended, unstarted) is always placed,
 * `lead.cold` ahead. Positions are clamped like the engine's target (0.25 s before the end).
 */
export function planStart(a: {
  st: number;
  /** the player's time (s) */
  t: number;
  s: PlaybackState;
  /** server-synchronised epoch ms */
  now: number;
  /** the video's duration (s); 0: not known */
  duration: number;
  lead: StartLeads;
  threshold: number;
}): StartPlan {
  const room = (leadS: number) => {
    const x = expectedPosition(a.s, a.now + leadS * 1000);
    return a.duration > 0 ? Math.min(x, Math.max(0, a.duration - 0.25)) : x;
  };
  if (a.st === PS.PAUSED) {
    const miss = a.t - room(a.lead.resume);
    // 1e-9: a miss of exactly the threshold, computed in floating point, is still within it
    if (Math.abs(miss) <= a.threshold + 1e-9) return { kind: "resume", seekTo: null, miss };
    return { kind: "resumeSeek", seekTo: room(a.lead.resumeSeek), miss };
  }
  return { kind: "cold", seekTo: room(a.lead.cold), miss: null };
}

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export function isPlaybackState(v: unknown): v is PlaybackState {
  if (!v || typeof v !== "object") return false;
  const s = v as Record<string, unknown>;
  return (
    (s.videoId === null || (typeof s.videoId === "string" && VIDEO_ID_RE.test(s.videoId))) &&
    typeof s.playing === "boolean" &&
    typeof s.pos === "number" &&
    Number.isFinite(s.pos) &&
    s.pos >= 0 &&
    typeof s.at === "number" &&
    Number.isFinite(s.at) &&
    typeof s.eventId === "string" &&
    s.eventId.length > 0 &&
    s.eventId.length <= 64 &&
    typeof s.by === "string" &&
    typeof s.device === "string"
  );
}

export function expectedPosition(s: PlaybackState, nowMs: number): number {
  if (!s.playing) return Math.max(0, s.pos);
  return Math.max(0, s.pos + Math.max(0, nowMs - s.at) / 1000);
}

/** Total order used for last-writer-wins. */
export function isNewer(a: PlaybackState, b: PlaybackState | null): boolean {
  if (!b) return true;
  if (a.at !== b.at) return a.at > b.at;
  return a.eventId > b.eventId;
}

export class SyncEngine {
  shared: PlaybackState | null = null;

  private player: PlayerAdapter | null = null;
  private suppressUntil = 0;
  /** a new video is loading: its stale/odd time reports are ignored entirely */
  private hardUntil = 0;
  private last: { t: number; m: number; st: number } | null = null;
  private seen = new Map<string, true>();
  private needsTap = false;
  private unlockTried = false;
  private playAttempts = 0;
  private driftCount = 0;
  private lastDrift: number | null = null;
  private corrections = 0;
  private lastPlayerState: number = PS.UNSTARTED;
  private pauseCandidateAt = 0;
  /** the user started playback on YouTube's controls while the room was paused (P1) */
  private playCandidateAt = 0;
  /** learned latencies in seconds (P3/P4): seek-while-playing -> PLAYING, play -> PLAYING */
  private seekLead = 0.25;
  private startLead = 0.15;
  private seekIssuedAt = 0;
  private playIssuedAt = 0;
  /** when the player last went BUFFERING (mono ms), 0 when not buffering */
  private bufferingSince = 0;
  private lastCorrectionAt = -1e9;
  /** ?debug=1: the received state whose first player command is being timed */
  private traceCmdFor: string | null = null;
  /** ?debug=1: the state the player should show next, and since when */
  private traceWait: { eventId: string; want: number; since: number } | null = null;
  /** ?debug=1&sync=v2: the start prototype (SYNC_V2) is on; P4 is then not used */
  private readonly v2: boolean;
  /** H3: start latencies learned apart, per kind of start */
  private readonly est: Record<StartKind, StartEstimate> = {
    cold: new StartEstimate(SYNC_V2.prior.cold),
    resume: new StartEstimate(SYNC_V2.prior.resume),
    resumeSeek: new StartEstimate(SYNC_V2.prior.resumeSeek),
  };
  /** H3: the start being timed until the player shows PLAYING (mono ms); always null outside v2 */
  private startIssued: { kind: StartKind; mono: number } | null = null;
  /** the last start this phone made in v2, for the panel */
  private lastStart: StartDecision | null = null;

  constructor(private readonly o: EngineOptions) {
    this.v2 = o.syncV2 === true;
  }

  // ------------------------------------------------------------------ utils
  private mono(): number {
    return this.o.mono ? this.o.mono() : performance.now();
  }

  private hidden(): boolean {
    return this.o.hidden ? this.o.hidden() : false;
  }

  private later(fn: () => void, ms: number): void {
    if (this.o.schedule) this.o.schedule(fn, ms);
    else setTimeout(fn, ms);
  }

  /** a YouTube-controls pause is broadcast once it has lasted this long (filters scrubbing) */
  private pauseWindow(): number {
    return TUNING.pauseConfirmMs;
  }

  /** P4: resume a paused player ahead by the learned start latency (never in v2, which replaces it) */
  private startComp(): boolean {
    return !this.v2 && (this.o.startComp ?? LATENCY.startComp);
  }

  /** H3 (v2): the start latencies to plan with (s) */
  private leads(): StartLeads {
    return { cold: this.est.cold.value(), resume: this.est.resume.value(), resumeSeek: this.est.resumeSeek.value() };
  }

  private driftLimits(): { max: number; strikes: number } {
    return LATENCY.drift
      ? { max: LATENCY.driftMax, strikes: LATENCY.driftStrikes }
      : { max: TUNING.driftMax, strikes: TUNING.driftStrikes };
  }

  /** exponential average of a measured latency; implausible samples are ignored */
  private learn(kind: "seek" | "start", ms: number): void {
    if (!(ms > 20 && ms < 2500)) return;
    const v = ms / 1000;
    if (kind === "seek") this.seekLead = this.seekLead * 0.7 + v * 0.3;
    else this.startLead = this.startLead * 0.7 + v * 0.3;
  }

  /** seek a PLAYING player so that it resumes on the timeline after its rebuffer */
  private seekPlaying(p: PlayerAdapter, target: number): void {
    this.startIssued = null; // v2: a start that needs this rebuffer too is not timed
    if (LATENCY.seekLead) {
      p.seek(target + this.seekLead);
      this.seekIssuedAt = this.mono();
    } else p.seek(target);
  }

  /** ?debug=1: where the room's timeline is now (s), if there is a room state */
  private roomPosition(): number | null {
    return this.shared ? this.target(this.shared) : null;
  }

  /**
   * ?debug=1 only: the same player, reporting every command it is given and the
   * first command issued for a received state.
   */
  private traced(p: PlayerAdapter): PlayerAdapter {
    const cmd = (name: "load" | "play" | "pause" | "seek", call: PlayerCall, t: number | null) => {
      const mono = this.mono();
      const id = this.traceCmdFor;
      if (id) {
        this.traceCmdFor = null;
        this.o.trace?.({ type: "command", eventId: id, cmd: name, mono });
      }
      const cur = p.ready() ? p.currentTime() : null;
      this.o.trace?.({ type: "call", cmd: call, t, cur, room: this.roomPosition(), mono });
    };
    return {
      ready: () => p.ready(),
      loadVideo: (id, start, autoplay) => {
        cmd("load", autoplay ? "load" : "cue", start);
        p.loadVideo(id, start, autoplay);
      },
      play: () => {
        cmd("play", "play", null);
        p.play();
      },
      pause: () => {
        cmd("pause", "pause", null);
        p.pause();
      },
      seek: (t) => {
        cmd("seek", "seek", t);
        p.seek(t);
      },
      currentTime: () => p.currentTime(),
      duration: () => p.duration(),
      state: () => p.state(),
      videoId: () => p.videoId(),
    };
  }

  /** ?debug=1: time how long the player takes to show `s` (a seek waits for its next event). */
  private expectEffect(eventId: string, s: PlaybackState, kind: TraceKind): void {
    const p = this.player;
    if (!p) return;
    const want = s.playing ? PS.PLAYING : kind === "video" ? PS.CUED : PS.PAUSED;
    if (kind !== "seek" && p.state() === want) {
      this.traceWait = null;
      this.o.trace?.({ type: "effect", eventId, state: want, mono: this.mono() });
      return;
    }
    this.traceWait = { eventId, want, since: this.mono() };
  }

  private remember(id: string): void {
    this.seen.set(id, true);
    if (this.seen.size > 500) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
  }

  private suppress(ms: number = TUNING.suppressMs, hard = false): void {
    const until = this.mono() + ms;
    this.suppressUntil = Math.max(this.suppressUntil, until);
    if (hard) {
      this.hardUntil = Math.max(this.hardUntil, until);
      this.last = null;
    }
  }

  private emit(): void {
    this.o.onChange?.(this.snapshot());
  }

  /** ?debug=1: a reading for the measurement panel (reads only, changes nothing). */
  debugInfo(): EngineDebugInfo {
    const p = this.player;
    const ok = !!p && p.ready();
    return {
      vt: ok ? p.currentTime() : null,
      st: ok ? p.state() : null,
      vid: ok ? p.videoId() : null,
      ev: this.shared?.eventId ?? null,
      room: this.roomPosition(),
      startComp: this.startComp(),
      startLead: this.startLead,
      seekLead: this.seekLead,
      lastDrift: this.lastDrift,
      corrections: this.corrections,
      ...(this.v2 ? { v2: this.v2Info() } : {}),
    };
  }

  private v2Info(): SyncV2Info {
    return {
      version: SYNC_V2.version,
      threshold: SYNC_V2.startThreshold,
      leads: this.leads(),
      samples: { cold: this.est.cold.count, resume: this.est.resume.count, resumeSeek: this.est.resumeSeek.count },
      last: this.lastStart ? { ...this.lastStart } : null,
    };
  }

  snapshot(): EngineSnapshot {
    return {
      shared: this.shared,
      ready: !!this.player?.ready(),
      needsTap: this.needsTap,
      unlockTried: this.unlockTried,
      lastDrift: this.lastDrift,
      corrections: this.corrections,
    };
  }

  /** Current media time and duration for the UI (falls back to the room's timeline). */
  mediaTime(): { t: number; d: number } {
    const p = this.player;
    const d = p && p.ready() ? p.duration() : 0;
    if (p && p.ready() && this.isActive(p.state()) && p.videoId() === this.shared?.videoId) {
      return { t: p.currentTime(), d };
    }
    return { t: this.shared ? this.target(this.shared) : 0, d };
  }

  private target(s: PlaybackState): number {
    const t = expectedPosition(s, this.o.now());
    const d = this.player?.duration() ?? 0;
    return d > 0 ? Math.min(t, Math.max(0, d - 0.25)) : t;
  }

  /** The player visibly shows the room's state (ends a video load's blind window early). */
  private settled(p: PlayerAdapter, s: PlaybackState): boolean {
    if (p.videoId() !== s.videoId) return false;
    const st = p.state();
    const shows = s.playing ? st === PS.PLAYING : st === PS.PAUSED || st === PS.CUED;
    return shows && Math.abs(p.currentTime() - this.target(s)) < 0.5;
  }

  private isActive(st: number): boolean {
    return st === PS.PLAYING || st === PS.PAUSED || st === PS.BUFFERING;
  }

  /** Position to use for a local action (cued players may not report time yet). */
  private actionPosition(): number {
    const p = this.player;
    if (p && p.ready() && this.isActive(p.state())) return Math.max(0, p.currentTime());
    return this.shared ? this.target(this.shared) : 0;
  }

  private setNeedsTap(v: boolean): void {
    if (this.needsTap === v) return;
    this.needsTap = v;
    if (!v) this.unlockTried = false;
    this.emit();
  }

  // ------------------------------------------------------------- lifecycle
  attach(player: PlayerAdapter): void {
    this.player = this.o.trace ? this.traced(player) : player;
    this.last = null;
    this.playAttempts = 0;
    this.applyToPlayer();
    this.emit();
  }

  detach(): void {
    this.player = null;
    this.last = null;
    this.startIssued = null;
    this.traceCmdFor = null;
    this.traceWait = null;
    this.emit();
  }

  /** Re-apply the shared state (after returning to the tab or reconnecting). */
  resync(): void {
    this.last = null;
    this.playAttempts = 0;
    this.driftCount = 0;
    this.pauseCandidateAt = 0;
    this.applyToPlayer();
  }

  /** The page went to the background: a pause caused by that is not the user's intent. */
  onHidden(): void {
    this.pauseCandidateAt = 0;
    this.last = null;
  }

  // ---------------------------------------------------------------- inputs
  /**
   * A state that came from somewhere else (broadcast, database, peer reply).
   * Returns true when it was applied.
   */
  applyRemote(input: unknown, source: "broadcast" | "db" | "peer" = "broadcast"): boolean {
    if (!isPlaybackState(input)) return false;
    const s = input;
    if (this.seen.has(s.eventId)) return false;
    this.remember(s.eventId);
    if (source === "broadcast" && s.device === this.o.device) return false;
    if (!isNewer(s, this.shared)) return false;
    const now = this.o.now();
    // A wrong device clock must never make a state "live in the future".
    const at = s.at > now + 3000 ? now : s.at;
    const prev = this.shared;
    this.shared = { ...s, at };
    this.pauseCandidateAt = 0;
    this.playCandidateAt = 0;
    const kind = this.o.trace ? traceKind(prev, s) : null;
    if (kind) {
      this.o.trace!({ type: "received", eventId: s.eventId, kind, source, from: s.device, at: s.at, recvNow: now, recvMono: this.mono() });
      this.traceCmdFor = s.eventId;
    }
    this.applyToPlayer();
    if (kind) {
      this.traceCmdFor = null;
      this.expectEffect(s.eventId, s, kind);
    }
    this.emit();
    return true;
  }

  /**
   * `input`: where the action came from and when (?debug=1); our own buttons by default.
   * `startIn` (v2 only, H1): the room's timeline starts this many seconds from now.
   */
  private commit(
    patch: Partial<Pick<PlaybackState, "videoId" | "playing" | "pos">>,
    input?: { origin: "youtube"; mono: number },
    startIn = 0,
  ): PlaybackState {
    const prev = this.shared;
    const s: PlaybackState = {
      videoId: patch.videoId !== undefined ? patch.videoId : (prev?.videoId ?? null),
      playing: patch.playing ?? prev?.playing ?? false,
      pos: Math.max(0, patch.pos ?? (prev ? this.target(prev) : 0)),
      // strictly newer than whatever we currently hold, so our action wins locally and remotely
      at: Math.max(this.o.now() + startIn * 1000, (prev?.at ?? 0) + 1),
      eventId: this.o.newId(),
      by: this.o.slot,
      device: this.o.device,
    };
    this.remember(s.eventId);
    this.shared = s;
    this.pauseCandidateAt = 0;
    this.playCandidateAt = 0;
    this.startIssued = null; // v2: a new room state ends the start being timed (a v2 play times its own after this)
    this.o.publish(s);
    if (this.o.trace) {
      const m = this.mono();
      const kind = traceKind(prev, s);
      const sent: Extract<TraceEvent, { type: "sent" }> = {
        type: "sent",
        eventId: s.eventId,
        kind,
        origin: input?.origin ?? "app",
        inputMono: input?.mono ?? m,
        sendMono: m,
      };
      if (startIn > 0) sent.lead = Math.max(0, Math.round((s.at - this.o.now()) * 10) / 10);
      this.o.trace(sent);
      // our own button: time how long this phone's player takes to show it
      if (!input) this.expectEffect(s.eventId, s, kind);
    }
    this.emit();
    return s;
  }

  // ------------------------------------------------------- local UI actions
  /** Our own Play button. Call synchronously inside the click handler (iOS gesture). */
  play(): void {
    const p = this.player;
    if (!p || !p.ready() || !this.shared?.videoId) return;
    let pos = this.actionPosition();
    const d = p.duration();
    if (d > 0 && pos >= d - 0.5) pos = 0; // finished: play again from the start
    this.hardUntil = 0; // the user acts on a player they can see: the load is over
    if (this.v2) {
      this.playV2(p, pos);
      return;
    }
    this.commit({ playing: true, pos });
    this.playAttempts = 0;
    const st = p.state();
    if (st === PS.CUED || st === PS.UNSTARTED || st === PS.ENDED) p.seek(pos);
    else if (this.startComp() && st === PS.PAUSED) p.seek(pos + this.startLead);
    if (this.startComp()) this.playIssuedAt = this.mono();
    p.play();
    this.suppress();
  }

  /**
   * H1 (v2, w = 0): our Play starts the room's timeline when this player is expected to
   * show PLAYING (the learned latency of this kind of start), so a plain resume needs no
   * seek here. A cold player (cued, ended) and a replay from the start are still placed.
   */
  private playV2(p: PlayerAdapter, pos: number): void {
    const st = p.state();
    const cold = st === PS.CUED || st === PS.UNSTARTED || st === PS.ENDED;
    const moved = st === PS.PAUSED && Math.abs(p.currentTime() - pos) > 0.05;
    const kind: StartKind | null = cold ? "cold" : st === PS.PAUSED ? (moved ? "resumeSeek" : "resume") : null;
    const lead = kind ? Math.min(this.est[kind].value(), SYNC_V2.maxLead) : 0;
    this.commit({ playing: true, pos }, undefined, lead);
    this.playAttempts = 0;
    if (cold || moved) p.seek(pos);
    if (kind) {
      this.startIssued = { kind, mono: this.mono() };
      this.lastStart = { by: "own", kind, seekTo: cold || moved ? pos : null, miss: null, lead };
    }
    p.play();
    this.suppress();
  }

  pause(): void {
    const p = this.player;
    if (!p || !p.ready() || !this.shared?.videoId) return;
    const pos = this.actionPosition();
    this.hardUntil = 0;
    this.commit({ playing: false, pos });
    p.pause();
    this.suppress();
  }

  toggle(): void {
    if (this.shared?.playing) this.pause();
    else this.play();
  }

  seekTo(seconds: number): void {
    const p = this.player;
    if (!p || !p.ready() || !this.shared?.videoId) return;
    const d = p.duration();
    const t = Math.max(0, d > 0 ? Math.min(seconds, d - 0.25) : seconds);
    this.hardUntil = 0;
    const s = this.commit({ pos: t });
    const st = p.state();
    const recue = !s.playing && (st === PS.CUED || st === PS.UNSTARTED);
    if (recue) p.loadVideo(s.videoId!, t, false);
    else if (s.playing && (st === PS.PLAYING || st === PS.BUFFERING)) this.seekPlaying(p, t);
    else p.seek(t);
    this.suppress(TUNING.suppressMs, recue);
  }

  seekBy(delta: number): void {
    this.seekTo(this.actionPosition() + delta);
  }

  /** Put a new video in the room (paused at `start`; anyone presses play). */
  load(videoId: string, start = 0): void {
    if (!VIDEO_ID_RE.test(videoId)) return;
    this.needsTap = false;
    this.unlockTried = false;
    this.commit({ videoId, playing: false, pos: Math.max(0, start) });
    const p = this.player;
    if (p && p.ready()) {
      p.loadVideo(videoId, Math.max(0, start), false);
      this.suppress(TUNING.loadSuppressMs, true);
    }
  }

  /** "Tap to join" button when the browser blocked autoplay. Call inside the click handler. */
  unlock(): void {
    const p = this.player;
    const s = this.shared;
    if (!p || !p.ready() || !s?.videoId) return;
    const t = this.target(s);
    const reload = p.videoId() !== s.videoId;
    if (reload) p.loadVideo(s.videoId, t, s.playing);
    else {
      p.seek(t);
      if (s.playing) p.play();
    }
    this.startIssued = null; // v2: a start after the user's tap is not timed
    this.playAttempts = 0;
    this.unlockTried = true;
    this.suppress(1500, reload);
    if (!s.playing) this.setNeedsTap(false);
    this.emit();
  }

  // ------------------------------------------------------ player callbacks
  onPlayerState(st: number): void {
    if (this.o.trace) {
      const p0 = this.player;
      const cur = p0 && p0.ready() ? p0.currentTime() : null;
      this.o.trace({ type: "state", state: st, cur, room: this.roomPosition(), mono: this.mono() });
    }
    const prev = this.lastPlayerState;
    this.lastPlayerState = st;
    const w = this.traceWait;
    if (w) {
      const now = this.mono();
      if (now - w.since > 10000) this.traceWait = null;
      else if (st === w.want) {
        this.traceWait = null;
        this.o.trace?.({ type: "effect", eventId: w.eventId, state: st, mono: now });
      }
    }
    if (st === PS.BUFFERING) {
      if (prev !== PS.BUFFERING) this.bufferingSince = this.mono();
    } else this.bufferingSince = 0;
    const p = this.player;
    const s = this.shared;
    if (!p || !s) return;

    if (st !== PS.PAUSED) this.pauseCandidateAt = 0;

    if (st === PS.PLAYING) {
      const m0 = this.mono();
      if (this.seekIssuedAt) this.learn("seek", m0 - this.seekIssuedAt);
      if (this.playIssuedAt) this.learn("start", m0 - this.playIssuedAt);
      this.seekIssuedAt = 0;
      this.playIssuedAt = 0;
      if (this.startIssued) {
        // H3 (v2): each kind of start learns only from its own starts
        this.est[this.startIssued.kind].add(m0 - this.startIssued.mono);
        this.startIssued = null;
      }
      this.playAttempts = 0;
      if (this.needsTap) {
        // The user tapped the video itself (or our unlock worked): rejoin the room's timeline.
        this.setNeedsTap(false);
        if (s.playing) {
          const t = this.target(s);
          if (Math.abs(p.currentTime() - t) > TUNING.driftMax / 2) p.seek(t);
          this.suppress();
        }
        return;
      }
    }

    const m = this.mono();
    if (m < this.suppressUntil) {
      // While our own command settles, callbacks may be its echoes. Only a pause
      // after real playback can be the user's; tick() still confirms it.
      if (st === PS.PAUSED && prev === PS.PLAYING && s.playing && !this.needsTap && m >= this.hardUntil) {
        this.pauseCandidateAt = m;
        if (LATENCY.preciseTimer) this.later(() => this.confirmPause(), this.pauseWindow() + 1);
      }
      return;
    }

    if (LATENCY.playCandidate && st === PS.BUFFERING && !s.playing && prev !== PS.PLAYING && !this.needsTap) {
      // Play pressed on the YouTube controls: PLAYING will commit it. Until then
      // tick() must not "enforce the pause" on the user's own start (P1).
      this.playCandidateAt = m;
      return;
    }

    if (st === PS.PLAYING && !s.playing) {
      // Play pressed on the YouTube controls.
      this.commit({ playing: true, pos: p.currentTime() }, { origin: "youtube", mono: this.playCandidateAt || m });
      return;
    }

    if (st === PS.PAUSED && s.playing && (prev === PS.PLAYING || prev === PS.BUFFERING) && !this.needsTap) {
      // Possibly a pause on the YouTube controls; confirmed in tick() so that
      // short pauses while scrubbing or iOS backgrounding are not broadcast.
      this.pauseCandidateAt = m;
      if (LATENCY.preciseTimer) this.later(() => this.confirmPause(), this.pauseWindow() + 1);
      return;
    }

    if (st === PS.ENDED && s.playing) {
      const d = p.duration();
      this.commit({ playing: false, pos: d > 0 ? d : p.currentTime() }, { origin: "youtube", mono: m });
    }
  }

  /** The pause window has passed: broadcast a still-standing YouTube-controls pause (P2). */
  private confirmPause(): void {
    const p = this.player;
    const s = this.shared;
    if (!this.pauseCandidateAt || !p || !p.ready() || !s || !s.videoId) return;
    const m = this.mono();
    if (this.hidden() || p.videoId() !== s.videoId || p.state() !== PS.PAUSED || !s.playing || m - this.pauseCandidateAt > 3000) {
      this.pauseCandidateAt = 0;
      return;
    }
    if (m - this.pauseCandidateAt < this.pauseWindow()) return;
    const input = this.pauseCandidateAt;
    this.pauseCandidateAt = 0;
    const t = p.currentTime();
    this.commit({ playing: false, pos: t }, { origin: "youtube", mono: input });
    this.last = { t, m, st: PS.PAUSED };
  }

  // ------------------------------------------------------------ periodic
  /** Call every ~250 ms. Detects scrubbing, corrects drift, detects blocked autoplay. */
  tick(): void {
    const p = this.player;
    const s = this.shared;
    if (!p || !p.ready() || !s || !s.videoId) {
      this.last = null;
      return;
    }
    if (this.hidden()) {
      this.last = null;
      this.pauseCandidateAt = 0;
      return;
    }
    const m = this.mono();
    if (m < this.hardUntil) {
      if (!this.settled(p, s)) {
        this.last = null;
        return;
      }
      // The new video shows the room's state: stop ignoring the player now, so
      // the YouTube controls work right away (e.g. its big play button).
      this.hardUntil = 0;
      this.suppressUntil = 0;
    }
    // our own last command is still settling: watch for scrubbing, change nothing
    const settling = m < this.suppressUntil;
    if (p.videoId() !== s.videoId) {
      this.last = null;
      if (!settling) this.applyToPlayer();
      return;
    }

    const st = p.state();
    const t = p.currentTime();
    const target = this.target(s);

    // 1) confirm a pause coming from the YouTube controls
    if (this.pauseCandidateAt) {
      if (st !== PS.PAUSED || !s.playing || m - this.pauseCandidateAt > 3000) {
        // stale (timers were frozen in the background) or no longer paused
        this.pauseCandidateAt = 0;
      } else if (m - this.pauseCandidateAt >= this.pauseWindow()) {
        const input = this.pauseCandidateAt;
        this.pauseCandidateAt = 0;
        this.commit({ playing: false, pos: t }, { origin: "youtube", mono: input });
        this.last = { t, m, st };
        return;
      } else {
        return;
      }
    }

    // 2) scrubbing on the YouTube controls: a jump between two samples that
    //    lands away from where the room is.
    const L = this.last;
    this.last = { t, m, st };
    if (L && !this.needsTap && this.isActive(L.st) && this.isActive(st)) {
      const dt = (m - L.m) / 1000;
      if (dt > 0 && dt < 2.5) {
        const advance = t - L.t;
        const moving = L.st === PS.PLAYING || L.st === PS.BUFFERING;
        const jumped = advance > (moving ? dt : 0) + TUNING.jump || advance < -TUNING.jump;
        if (jumped && Math.abs(t - target) > TUNING.seekAway) {
          let pos = t;
          if (LATENCY.seekLead && s.playing && st === PS.BUFFERING) {
            // The scrub is still rebuffering: publish the timeline this player will
            // actually follow (it resumes at t after the remaining rebuffer), so
            // the partner, who aims ahead by its own rebuffer, lands next to us.
            const waited = this.bufferingSince ? (m - this.bufferingSince) / 1000 : 0;
            pos = Math.max(0, t - Math.max(0, this.seekLead - waited));
          }
          // the scrub happened after the previous sample: L.m bounds its time
          this.commit({ pos, playing: s.playing }, { origin: "youtube", mono: L.m });
          return;
        }
      }
    }
    if (settling) return;

    // 3) enforce the shared state
    const d = p.duration();
    const atEnd = d > 0 && target >= d - 0.5;
    if (s.playing) {
      if (st === PS.PLAYING) {
        this.playAttempts = 0;
        const drift = t - target;
        this.lastDrift = drift;
        const lim = this.driftLimits();
        if (Math.abs(drift) > lim.max && !atEnd) {
          this.driftCount++;
          const cooled = !LATENCY.drift || m - this.lastCorrectionAt >= LATENCY.driftCooldownMs;
          if (this.driftCount >= lim.strikes && cooled) {
            this.driftCount = 0;
            this.corrections++;
            this.lastCorrectionAt = m;
            this.seekPlaying(p, target);
            this.suppress();
            this.emit();
          }
        } else {
          this.driftCount = 0;
        }
      } else if (st === PS.BUFFERING) {
        this.driftCount = 0;
      } else if (!atEnd && !this.needsTap) {
        if (this.playAttempts < TUNING.playAttempts) {
          this.playAttempts++;
          this.startIssued = null; // v2: a retried start is not timed
          if (Math.abs(t - target) > 0.5) p.seek(target);
          p.play();
          this.suppress(1500);
        } else {
          this.setNeedsTap(true);
        }
      }
    } else {
      this.driftCount = 0;
      this.lastDrift = null;
      if (st !== PS.PLAYING && st !== PS.BUFFERING) this.playCandidateAt = 0;
      if (st === PS.PLAYING || st === PS.BUFFERING) {
        if (LATENCY.playCandidate && this.playCandidateAt && m - this.playCandidateAt < 10000) return;
        this.playCandidateAt = 0;
        p.pause();
        this.suppress(800);
      } else if (st === PS.PAUSED && Math.abs(t - s.pos) > TUNING.driftMax) {
        p.seek(s.pos);
        this.suppress(800);
      }
    }
  }

  // ------------------------------------------------------------- applying
  private applyToPlayer(): void {
    const p = this.player;
    const s = this.shared;
    if (!p || !p.ready() || !s || !s.videoId) return;
    const target = this.target(s);

    if (p.videoId() !== s.videoId) {
      p.loadVideo(s.videoId, target, s.playing);
      this.startIssued = null; // v2: a video load is not a timed start
      this.playAttempts = s.playing ? 1 : 0;
      this.suppress(TUNING.loadSuppressMs, true);
      return;
    }

    const st = p.state();
    const t = p.currentTime();
    if (s.playing) {
      if (this.needsTap) return; // wait for the user's tap; keep the banner up
      const moving = st === PS.PLAYING || st === PS.BUFFERING;
      if (this.v2 && !moving) {
        // H2 (v2): seek only when the player would start more than the threshold off
        const lead = this.leads();
        const plan = planStart({ st, t, s, now: this.o.now(), duration: p.duration(), lead, threshold: SYNC_V2.startThreshold });
        if (plan.seekTo !== null) p.seek(plan.seekTo);
        this.startIssued = { kind: plan.kind, mono: this.mono() };
        this.lastStart = { by: "remote", ...plan, lead: lead[plan.kind] };
      } else if (this.startComp() && st === PS.PAUSED) {
        const goal = target + this.startLead;
        if (Math.abs(t - goal) > 0.05) p.seek(goal);
        this.playIssuedAt = this.mono();
      } else if (Math.abs(t - target) > this.driftLimits().max / 2 || !this.isActive(st)) {
        if (moving) this.seekPlaying(p, target);
        else p.seek(target);
      }
      if (st !== PS.PLAYING && st !== PS.BUFFERING) {
        p.play();
        this.playAttempts++;
      }
    } else {
      this.startIssued = null; // v2: the start was cancelled
      if (this.needsTap) this.setNeedsTap(false);
      if (st === PS.PLAYING || st === PS.BUFFERING) p.pause();
      if (Math.abs(t - target) > LATENCY.pausedAlign) {
        // seekTo() on a cued video starts playback, so re-cue at the position instead.
        if (st === PS.CUED || st === PS.UNSTARTED) {
          p.loadVideo(s.videoId, target, false);
          this.suppress(TUNING.suppressMs, true);
          return;
        }
        p.seek(target);
      }
    }
    this.suppress();
  }
}
