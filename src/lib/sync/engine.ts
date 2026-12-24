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
  /** false: the provider gives no time right now, and currentTime() only answers 0; left out: it always does */
  timeKnown?(): boolean;
  /** how much of the video is loaded (0..1); null: the provider gives no number; left out: it has none. Asked in ?debug=1&sync=v2 only */
  loadedFraction?(): number | null;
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
  /** ?debug=1&sync=v2 only (absent otherwise, never in the database): how the phone whose play this is started (R5) */
  start?: StartNote;
}

/**
 * ?debug=1&sync=v2 (R5): what the phone that pressed Play tells the other one about its own
 * start, so that both make the same one. It travels with the play, and once more when the
 * sender's player has really started (`began`), which the other phone sends back: from then on
 * both go by that start. Other versions ignore it.
 */
export interface StartNote {
  /** the sender's SYNC_V2.version: a note of another revision is not used */
  ver: number;
  /** its kind of start; null: its player was already playing (YouTube's own controls; our Play before a pause had shown) */
  kind: StartKind | null;
  /** how long after its playVideo it expects to play (ms): the room's timeline starts then */
  lead: number;
  /** it has measured that itself; false: it has not started this way yet, so `lead` is only the prior */
  learned: boolean;
  /**
   * when its player was at `pos`, by where it is once it plays steadily (server-synchronised epoch
   * ms); left out until measured. A start more than the drift limit late is measured after its own
   * drift correction, which has put it close to the plan by then
   */
  began?: number;
  /**
   * the other phone, sending the play back, goes by `began` too. One in the default mode or of
   * another version sends back whatever it holds as well, but stays on `at`.
   */
  heard?: boolean;
  /**
   * a cold start of a player that stood at the end of the video: no first load, so its `lead` says nothing about
   * one, and it is learned apart (StartPool); left out: it did not stand there, or an older page does not say
   */
  replay?: boolean;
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
  /** ?debug=1&sync=v2 only (R5): send the play we hold again, with its measured start; nothing is saved */
  announce?: (s: PlaybackState) => void;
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

/**
 * ?debug=1&sync=v2: the kinds of start whose latencies are learned apart (H3). `afterSeek`
 * (R1): a start without a seek of its own that came soon after a real seek on this player
 * and was slower than a resume (the player was still loading the new position).
 */
export type StartKind = "cold" | "resume" | "resumeSeek" | "afterSeek";

/** A start latency per kind (s). */
export type StartLeads = Record<StartKind, number>;

/** How a player that is not moving is started for a playing room (H2). */
export interface StartPlan {
  kind: StartKind;
  /** where the player is sent before playVideo (s); null: it is just started */
  seekTo: number | null;
  /** predicted player minus room at PLAYING without a seek (s); null for a cold start that is placed */
  miss: number | null;
}

/** A start this phone made (?debug=1&sync=v2), for the panel. */
export interface StartDecision extends StartPlan {
  /** own: our Play button; remote: the room's play applied to this player */
  by: "own" | "remote";
  /** the start latency it assumed (s): own: how far ahead the room's timeline was started; remote: the prediction's horizon */
  lead: number;
}

/**
 * R1: what moved a paused player. app: our own seek (slider, ±10 s); youtube: YouTube's own
 * controls; room: the other phone's seek, applied to this player.
 */
export type SeekType = "app" | "youtube" | "room";

/** R1: the last real seek on this phone's player, as the panel and the start records show it. */
export interface SeekInfo {
  type: SeekType;
  /** the seat that made it */
  by: string;
  /**
   * ms from the seek to the moment this was read (in a start record: to playVideo). A YouTube
   * scrub counts from when the engine saw it: up to 250 ms after it happened.
   */
  sinceMs: number;
  /** how far it moved this player (s) */
  dist: number;
}

/** Why a timed start ended: it showed PLAYING, or something else came first (then it teaches nothing). */
export type StartEnd = "playing" | "own" | "pause" | "seek" | "retry" | "tap" | "load" | "detach" | "restart";

/**
 * Why a start that showed PLAYING taught nothing (?debug=1&sync=v2), the first that applies:
 *  - hidden: the page was hidden meanwhile
 *  - retry: it was given again on the way, so which playVideo it answered to cannot be told
 *  - refused: the browser had refused it, as YouTube said (onAutoplayBlocked). It plays because the user tapped
 *    YouTube's own button, so its time is mostly how long that took
 *  - oldVideo: the video had just been cued, and YouTube still answered for the one before, which had ended: it
 *    starts that one again, and the play is lost as the new one comes (on a computer), so the PLAYING was not its own
 *  - unsettled: it began at the end of the video and has not played steadily yet, or something came before it did
 *    (a pause, a seek, the page hidden): see StartRecord.settled
 *  - earlierLoad: a cold start whose video something had begun to load before it, since it was cued
 *    (a start cut short, a refused one), or some of which was loaded, as YouTube said: how much there
 *    was still to load cannot be told
 *  - implausible: no time a start can take (StartEstimate.add)
 */
export type StartSkip = "hidden" | "retry" | "refused" | "oldVideo" | "unsettled" | "earlierLoad" | "implausible";

/** What a start teaches: its kind's latency, or (replay) that of a start from the end of the video, which is planned as a cold one. */
export type StartPool = StartKind | "replay";

/**
 * One reading taken while a start was under way (?debug=1&sync=v2). It is written down, and nothing goes by it,
 * but for the first one's `loaded`: with some of its video loaded, a cold start teaches nothing ("earlierLoad").
 */
export interface StartReading {
  /** ms since the start's playVideo, the first one if it was given again */
  ms: number;
  /** what the player said was loaded then (0..1); null: it gave no number, or none for this video yet */
  loaded: number | null;
  /** how much later than planned the check (tick) that took this reading ran (ms), at least (see readStart); null: no check took it, or its planned time is not known */
  tickDelay: number | null;
}

/** R3 (?debug=1&sync=v2): one start this phone made, and what it learned from it. */
export interface StartRecord {
  /** when playVideo was given: server-synchronised epoch ms */
  at: number;
  /** own: our Play button; remote: the room's play applied to this player */
  by: "own" | "remote";
  /** the room state it started */
  eventId: string | null;
  /** its class, as it was planned */
  kind: StartKind;
  /**
   * R8: the player just before the start's own commands: its state (PS) and its time (s; null: YouTube gave none).
   * For about 200 ms after a video was cued YouTube still answers for the one before it.
   */
  st: number;
  t: number | null;
  /** where the start itself sent the player before playVideo (s); null: no seek of its own */
  seekTo: number | null;
  /** the last real seek on this player before the start; null: none since it last played */
  seek: SeekInfo | null;
  /** the learned window then (ms): a start this soon after a seek was expected to be slow */
  windowMs: number;
  /** the start latency it assumed (s) */
  lead: number;
  /** the resume latency then (s): after a seek, a start more than the threshold slower than this was slow */
  resume: number;
  /** playVideo -> PLAYING (ms); null until it shows PLAYING */
  ms: number | null;
  /** after a seek (R5: or while one of the engine's own still loaded): whether it was slow; null when there was no seek to compare it for */
  slow: boolean | null;
  /** the learning pool its sample went to; null: none (pending, ended before PLAYING, or see `skipped`) */
  pool: StartPool | null;
  /** null while pending */
  end: StartEnd | null;
  /** R8: ms from playVideo to YouTube's onAutoplayBlocked; null: none came while pending, which proves nothing */
  blocked: number | null;
  /** R5, remote: the sender's start as its note gave it (lead in ms); null: our own play, or no usable note came */
  sender: Pick<StartNote, "kind" | "lead" | "learned" | "replay"> | null;
  /** R5: how much later than planned the sender's player (own: this one) was when it was measured (ms, see StartNote.began); null: not measured */
  late: number | null;
  /**
   * R5: this player minus the start both phones go by, compared once both play (s; own: once the
   * other phone goes by it too; our own play started here once more: minus the timeline it is on
   * then, which is the plan until that); null: not compared
   */
  off: number | null;
  /** R5: whether that moved this player (a single seek); null: not compared */
  aligned: boolean | null;
  /** R5: how long that seek stopped this player (ms), and how far off it was after it (s); null: not moved, or not measured */
  stop: number | null;
  left: number | null;
  /** R5, own: whether the other phone has said that it goes by our measured start, so both do; null: not measured */
  agreed: boolean | null;
  /** ms from this start's playVideo to each further one the tick gave because it had not come up; such a start keeps the end "retry" */
  retries: number[];
  /** given again on the way: its first playVideo -> PLAYING (ms), which `ms` leaves out; null: not given again, or not come up */
  shown: number | null;
  /** it showed PLAYING and taught nothing: why; null: it did teach, or did not show PLAYING */
  skipped: StartSkip | null;
  /**
   * only there for a start from the end of the video: ms from playVideo until it really played, by where it was
   * once it played steadily. That is what it teaches, not `ms`: YouTube says PLAYING some 20 to 75 ms after such a
   * start, loads after that, and really plays 0.1 to 1.2 s after it (on a computer); null: not measured
   */
  settled?: number | null;
  /**
   * what was read on the way: at playVideo (just before the start's own commands), at every check until PLAYING
   * (none while the page was hidden, nor after ten seconds), and then
   */
  readings: StartReading[];
}

export interface SyncV2Info {
  /** prototype revision (SYNC_V2.version): the two phones' panels compare it */
  version: number;
  /** predicted misses up to this are left alone (s) */
  threshold: number;
  /** learned start latencies (s), the prior until a kind has a sample */
  leads: StartLeads;
  /** the priors of this revision (s): cold is on trial, for a video's first start only; coldAgain: for one started before */
  prior: StartLeads & { coldAgain: number };
  /** samples behind each latency (newest SYNC_V2.samples) */
  samples: Record<StartKind, number>;
  /** R7: how many of the resume samples are so slow that they do not count until there are three */
  held: number;
  /** a start from the end of the video, in place of `leads.cold`: its latency (s; prior.coldAgain until a sample counts), the samples behind it, and how many of them do not count yet (R7) */
  replay: { lead: number; samples: number; held: number };
  last: StartDecision | null;
  /**
   * R1: the learned window (ms; 0: no start is expected to be slow after a seek) and the
   * starts after a seek it was learned from (newest SYNC_V2.samples), oldest first
   */
  window: { ms: number; obs: { gapMs: number; slow: boolean }[] };
  /** R1: the last real seek on this player, until the player plays */
  seek: SeekInfo | null;
  /** R3: this phone's newest starts, oldest first */
  starts: StartRecord[];
  /** R5: the newest of them is the start this phone is in; false: that one has no record (the tick or a video load made it, ...), or the room is paused */
  current: boolean;
  /** R5: how often this phone moved its player to the sender's measured start, and how far ahead such a seek aims now (s) */
  aligns: number;
  alignLead: number;
}

/** What a state change did, for the ?debug=1 measurements. */
export type TraceKind = "play" | "pause" | "seek" | "video";

/** A command given to the player (?debug=1): load starts playback, cue does not. */
export type PlayerCall = "load" | "cue" | "play" | "pause" | "seek";

/** What made the engine apply the room's state to the player: a state that came in, a new player, the page's return, the tick. */
type Applied = "room" | "attach" | "return" | "tick";

/** v2: a start being timed until the player shows PLAYING */
interface Timed {
  kind: StartKind;
  /** its playVideo (mono ms) */
  mono: number;
  rec: StartRecord;
  /** R5: a seek of the engine's own still loaded under it */
  waits: boolean;
  /** a cold one whose video had begun to load before it (see StartSkip) */
  earlier: boolean;
  /** when the page was first hidden under it (mono ms; 0: it already was when it was given); null: never */
  away: number | null;
  /** a check (tick) came late under it, as in a hidden page, which is slowed down, or stands still */
  held: boolean;
}

/** v2: the player as a start finds it, read before the start's own commands: a seek already loads a cued video */
interface Found {
  /** its state (PS) */
  st: number;
  /** its time (s); null: YouTube gave none */
  t: number | null;
  /** what it says is loaded (0..1); null: no number, or none for this video yet */
  loaded: number | null;
  /** something had begun to load its video since it was cued */
  ran: boolean;
}

/**
 * R8 (?debug=1&sync=v2): why the engine gave a command: what made it act, and what for.
 *  - own: our buttons; tap: the user's tap that joins; player: an event of YouTube's
 *  - load: the room's video; place: to where a start begins; start: playVideo; seek: where the
 *    user went; follow: a moving player onto the room's timeline; stop: the room is paused;
 *    stand: a paused player onto the room's position; retry: a start was given and it has not
 *    started; drift: more than the drift limit off; align: onto the sender's measured start (R5);
 *    rejoin: a tap has started it, back onto the timeline
 *    (player:drift: its first load has come up more than the drift limit off, R6)
 */
export type CallReason =
  | `own:${"load" | "place" | "start" | "seek" | "stop"}`
  | `tap:${"load" | "place" | "start" | "stand"}`
  | `${Applied}:${"load" | "place" | "start" | "follow" | "stop" | "stand"}`
  | `tick:${"retry" | "drift" | "align"}`
  | `player:${"rejoin" | "drift"}`;

/** The player as the engine commands it: every command says why it is given (the players themselves ignore that). */
interface Commanded extends Omit<PlayerAdapter, "loadVideo" | "play" | "pause" | "seek"> {
  loadVideo(id: string, start: number, autoplay: boolean, why: CallReason): void;
  play(why: CallReason): void;
  pause(why: CallReason): void;
  seek(t: number, why: CallReason): void;
}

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
   * player's time just before it; `room`: where the room's timeline is at that moment;
   * `why` (R8): ?debug=1&sync=v2 only, absent otherwise.
   */
  | { type: "call"; cmd: PlayerCall; t: number | null; cur: number | null; room: number | null; mono: number; why?: CallReason }
  /** Every state the player reports (BUFFERING, PLAYING, PAUSED, ...), with the same positions. */
  | { type: "state"; state: number; cur: number | null; room: number | null; mono: number }
  /** R8, ?debug=1&sync=v2 only: YouTube says that the browser refused a start. */
  | { type: "blocked"; cur: number | null; room: number | null; mono: number };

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
 *  - R1: each phone remembers the last real seek on its player (ours, YouTube's controls',
 *    the other phone's). A start after it that is more than `startThreshold` slower than a
 *    resume teaches `afterSeek`, any other teaches `resume`; how soon after a seek a start is
 *    still slow is learned from those same starts (SeekWindow), not set by hand.
 *  - R6: a cued player that says it stands at the very beginning, where the engine left it too,
 *    is started without the seek to where it is. After a seek YouTube shows UNSTARTED for the
 *    whole load, so the tick takes a slow one for a refused start and skips into the video;
 *    without it YouTube shows BUFFERING (both measured in a desktop browser, not on an iPhone).
 *    From any other position the seek stays.
 *  - R7: one extremely slow resume, or start from the end of the video, among the first ones does not plan the next
 *    (StartEstimate).
 *  - R8: every command says why it was given, and YouTube's onAutoplayBlocked is recorded.
 */
export const SYNC_V2 = {
  /** prototype revision: the two phones' panels compare it (2: R1-R3, the start after a seek; 3: R5, one start; 4: R6-R8) */
  version: 4,
  /** H2: a predicted start error up to this is left alone (s); R1: a start this much slower than a resume was slow */
  startThreshold: 0.3,
  /**
   * H3: start latencies (s) until a kind has its own samples (from the iPhone measurements;
   * cold: on trial, not an optimum: the two first starts measured took 1297 and 2045 ms;
   * afterSeek: 903 ms, measured after a seek; this phone's own learning never plans it before it
   * has a sample, a sender that has learned it may ask for it: R5)
   */
  prior: { cold: 1.3, resume: 0.25, resumeSeek: 0.75, afterSeek: 0.9 },
  /** H3: the median of the newest this many samples of a kind (one outlier cannot move it far); R1: as many starts after a seek */
  samples: 5,
  /** H1: the room's timeline is started at most this far ahead of our Play (s) */
  maxLead: 2.5,
} as const;

/** R5 (?debug=1&sync=v2): between two ticks the player may move this much more or less than the time that passed (s) */
const STEADY_S = 0.1;

/**
 * R5 (?debug=1&sync=v2): how long the alignment's seek is expected to stop the player until it has
 * made one (s). As much as the start threshold: so the first one ends within that threshold whether
 * such a seek takes no time (the position is buffered) or up to 0.6 s. The one measured on the
 * iPhones (1.3 s forward while playing) showed PLAYING after about 450 ms, some of which YouTube
 * may only have reported late.
 */
const ALIGN_STOP_S = 0.3;

/** R5 (?debug=1&sync=v2): a seek of the engine's own that has not shown by then never will (ms) */
const SEEK_SHOWS_MS = 5000;

/**
 * R6 (?debug=1&sync=v2): a first start still BUFFERING after this long asks for a tap (ms). On a
 * computer a refused one goes back to UNSTARTED at once, and the tries end in the same question
 * after 3 to 5 s; should a phone leave it BUFFERING, it still comes.
 */
const OPENING_MS = 5000;

/**
 * R6 (?debug=1&sync=v2): the prior of a cold start of a video that was started before (paused
 * while it still loaded, or played to its end) is what it was before the trial of prior.cold (s).
 * Its data may be there already: on a computer such a start took 25 to 300 ms, and a room 1.3 s
 * behind it is a visible correction on both phones.
 */
const COLD_AGAIN_S = 0.8;

/** R3 (?debug=1&sync=v2): how many of the newest starts the panel and the JSON keep */
const START_RECORDS = 20;

/** how often the page is to call tick() (ms) */
export const TICK_MS = 250;

/** ?debug=1&sync=v2: readings kept of one start besides the one at PLAYING: ten seconds of checks */
const START_READINGS = 41;

/**
 * ?debug=1&sync=v2: a check may seem this much early (ms), as clocks are read to the millisecond.
 * Earlier still, it was not planned TICK_MS after the one before: some browsers keep the first
 * rhythm after a late check (Chromium), others go on from the late one (WebKit).
 */
const TICK_EARLY_MS = 2;

/** ?debug=1&sync=v2: with more than this between two checks (ms) the page was held up: a hidden one is slowed down, or stands still */
const TICK_HELD_MS = TICK_MS + 50;

/**
 * ?debug=1&sync=v2: a load that began no longer than this before a start (ms) is that start's own:
 * as the page comes back, the room's state and the return may both give the start, one right after the other.
 */
const AT_ONCE_MS = 20;

export function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** H3 (?debug=1&sync=v2): one kind of start's latency, the median of its newest samples. */
export class StartEstimate {
  private xs: number[] = [];

  /**
   * `min`: the shortest plausible sample (ms). `trust` (R7, s): a median of one or two samples
   * cannot tell an outlier, so until there are three a slower one is kept, but not planned with.
   */
  constructor(
    private readonly prior: number,
    private readonly min = 20,
    private readonly trust = Number.POSITIVE_INFINITY,
  ) {}

  /** one measured start (ms); implausible samples are ignored, as in P3/P4. True: it was taken. */
  add(ms: number): boolean {
    if (!(ms > this.min && ms < 2500)) return false;
    this.xs.push(ms / 1000);
    if (this.xs.length > SYNC_V2.samples) this.xs.shift();
    return true;
  }

  get count(): number {
    return this.xs.length;
  }

  /** the samples that count: from the third on all of them, the median leaves one outlier out by itself */
  private counted(): number[] {
    return this.xs.length < 3 ? this.xs.filter((x) => x <= this.trust) : this.xs;
  }

  /** R7: samples kept that do not count yet */
  get held(): number {
    return this.xs.length - this.counted().length;
  }

  /** whether value() is this phone's own measurement, not the prior */
  get learned(): boolean {
    return this.counted().length > 0;
  }

  /** seconds: the prior until there is a sample that counts */
  value(): number {
    return median(this.counted()) ?? this.prior;
  }
}

/**
 * R1 (?debug=1&sync=v2): how soon after a real seek a start is still slow, learned from
 * the starts that followed a seek: each is the time from the seek to its playVideo, and
 * whether it was slow. The window is the boundary that sorts the newest of them best (a
 * start sooner than it was slow, a later one was not): 0, a point halfway between two
 * neighbouring times, or just past the latest one. Ties go to the smaller window, so
 * contradicting starts shrink it, down to 0: then every start counts as a resume, as before R1.
 */
export class SeekWindow {
  private xs: { gapMs: number; slow: boolean }[] = [];

  /** a start `gapMs` after a seek, and whether it was slow */
  observe(gapMs: number, slow: boolean): void {
    if (!(gapMs >= 0 && gapMs < Number.POSITIVE_INFINITY)) return;
    this.xs.push({ gapMs, slow });
    if (this.xs.length > SYNC_V2.samples) this.xs.shift();
  }

  /** the starts it was learned from, oldest first */
  get observations(): { gapMs: number; slow: boolean }[] {
    return this.xs.map((x) => ({ ...x }));
  }

  /** ms: a start sooner than this after a seek is expected to be slow; 0 until one was */
  value(): number {
    const gaps = [...new Set(this.xs.map((x) => x.gapMs))].sort((a, b) => a - b);
    if (gaps.length === 0) return 0;
    const candidates = [0];
    for (let i = 1; i < gaps.length; i++) candidates.push((gaps[i - 1] + gaps[i]) / 2);
    candidates.push(gaps[gaps.length - 1] + 1);
    let best = 0;
    let fewest = Number.POSITIVE_INFINITY;
    for (const w of candidates) {
      const wrong = this.xs.filter((x) => x.gapMs < w !== x.slow).length;
      if (wrong < fewest) {
        best = w;
        fewest = wrong;
      }
    }
    return best;
  }
}

/**
 * H2 (?debug=1&sync=v2): how to start a player that is not moving for a playing room.
 * A paused player is expected to show PLAYING `lead.resume` s after playVideo, at the time
 * it shows now. It is just started when that lands within `threshold` of the room's
 * timeline; otherwise it is first sent to where the room will be after a resume with a
 * seek (`lead.resumeSeek`). Any other player (cued, ended, unstarted) is placed, `lead.cold`
 * ahead, except (R6) one that stands at the beginning of the video, when starting there lands
 * within the threshold too. Positions are clamped like the engine's target
 * (0.25 s before the end).
 * R1: soon after a real seek the player is expected to start as `afterSeek` instead
 * (`resumeKind`), and the prediction uses that latency.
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
  /** R1: what a start without a seek is expected to be on this player now; left out: a resume */
  resumeKind?: "resume" | "afterSeek";
  /** R6: the player is cued at the very beginning, where a plain playVideo is expected to start it; left out: not known */
  atBeginning?: boolean;
}): StartPlan {
  const room = (leadS: number) => {
    const x = expectedPosition(a.s, a.now + leadS * 1000);
    return a.duration > 0 ? Math.min(x, Math.max(0, a.duration - 0.25)) : x;
  };
  if (a.st === PS.PAUSED) {
    const as = a.resumeKind ?? "resume";
    const miss = a.t - room(a.lead[as]);
    // 1e-9: a miss of exactly the threshold, computed in floating point, is still within it
    if (Math.abs(miss) <= a.threshold + 1e-9) return { kind: as, seekTo: null, miss };
    return { kind: "resumeSeek", seekTo: room(a.lead.resumeSeek), miss };
  }
  if (a.atBeginning) {
    const miss = a.t - room(a.lead.cold);
    if (Math.abs(miss) <= a.threshold + 1e-9) return { kind: "cold", seekTo: null, miss };
  }
  return { kind: "cold", seekTo: room(a.lead.cold), miss: null };
}

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

const START_KINDS = new Set<unknown>(["cold", "resume", "resumeSeek", "afterSeek"] satisfies StartKind[]);

/**
 * R5 (?debug=1&sync=v2): the start note of a received play, checked; undefined: none, one of
 * another revision, or not usable (the play itself still counts, as without a note). `at` is
 * the play's, as this phone holds it: a measured start further from it than the drift limit
 * is left out, because the sender never sends one (its own drift correction comes first).
 */
function startNote(s: PlaybackState, at: number): StartNote | undefined {
  const n: unknown = s.start;
  if (!s.playing || !n || typeof n !== "object") return undefined;
  const { ver, kind, lead, learned, began, replay } = n as Record<string, unknown>;
  if (ver !== SYNC_V2.version || !(kind === null || START_KINDS.has(kind))) return undefined;
  if (typeof lead !== "number" || !(lead >= 0 && lead <= SYNC_V2.maxLead * 1000)) return undefined;
  const note: StartNote = { ver, kind: kind as StartKind | null, lead, learned: learned === true };
  if (kind === "cold" && replay === true) note.replay = true;
  if (typeof began === "number" && Math.abs(began - at) <= TUNING.driftMax * 1000 + 1) {
    note.began = began;
    note.heard = true; // this phone goes by it from now on
  }
  return note;
}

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

  private player: Commanded | null = null;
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
  readonly v2: boolean;
  /** H3: start latencies learned apart, per kind of start */
  private readonly est: Record<StartKind, StartEstimate> = {
    cold: new StartEstimate(SYNC_V2.prior.cold),
    // R7: as far above the prior as the drift limit: planning a normal resume with more than that would visibly correct it
    resume: new StartEstimate(SYNC_V2.prior.resume, 20, SYNC_V2.prior.resume + TUNING.driftMax),
    resumeSeek: new StartEstimate(SYNC_V2.prior.resumeSeek),
    afterSeek: new StartEstimate(SYNC_V2.prior.afterSeek),
  };
  /**
   * v2: a start from the end of the video, apart from `est.cold`: that one is a first load, which takes far longer.
   * In one pool the two spoil each other's plan by about a second, which is a visible correction on both phones.
   * R7: trusted as far as a resume, since it takes about as long where the beginning is still loaded.
   */
  private readonly replayEst = new StartEstimate(COLD_AGAIN_S, -100, SYNC_V2.prior.resume + TUNING.driftMax);
  /** v2: such a start that has shown PLAYING, until it plays steadily and can be measured (replayDone) */
  private replaying: Timed | null = null;
  /** H3: the start being timed until the player shows PLAYING; always null outside v2 */
  private startIssued: Timed | null = null;
  /** v2: the start being measured: the same one, but also past a retry, which ends its timing (nothing is learned) and not its measurement */
  private measuring: Timed | null = null;
  /** v2: when the last check (tick) ran with the page in sight (mono ms); null: none has since it was hidden */
  private lastTick: number | null = null;
  /** v2: when the last check ran, in sight or not (mono ms) */
  private checked = 0;
  /**
   * v2: since when this video loads (mono ms), the engine having put it there: our first seek or play of it, or a load
   * that was to play at once; 0: YouTube told of one (BUFFERING, PLAYING) that nothing of ours began; null: it has not begun
   */
  private loadSince: number | null = null;
  /**
   * v2: the engine has cued a video and YouTube has not said so yet: until then (170 to 500 ms on a computer) it
   * answers for the one before. After a load that is to play at once it gives no number, then the new one's.
   */
  private cueing = false;
  /** the last start this phone made in v2, for the panel */
  private lastStart: StartDecision | null = null;
  /** R1 (v2): how soon after a seek a start is still slow, learned */
  private readonly seekWindow = new SeekWindow();
  /** R1 (v2): the last real seek on this player while the room was paused (mono ms); cleared once it plays */
  private lastSeek: { type: SeekType; by: string; mono: number; dist: number } | null = null;
  /** R3 (v2): the newest starts, oldest first */
  private readonly starts: StartRecord[] = [];
  /** R5 (v2): our own play, whose start is still to be measured: not any more once the page was hidden */
  private unmeasured = false;
  /** R5 (v2): our own play: the other phone goes by its measured start too, so this one may */
  private agreed = false;
  /** R5 (v2): this start of the state held was compared with the sender's (once per start), or is the sender's */
  private compared = false;
  /** R5 (v2): the record of that start; null: it has none (the tick or a video load made it, or the player already played) */
  private rec: StartRecord | null = null;
  private aligns = 0;
  /**
   * R5 (v2): how long that one seek stops this player, learned from those seeks alone (a skip
   * may load for a second where this one stays nearby)
   */
  private readonly alignStop = new StartEstimate(ALIGN_STOP_S, -100);
  /** R5 (v2): such a seek being timed until the player moves again: where to, and when (mono ms) */
  private aligning: { to: number; mono: number } | null = null;
  /**
   * R5 (v2): the engine's own last seek: where to, when (mono ms), the time the player showed then
   * (null once it plays), where earlier ones went that had not shown yet (they may show first),
   * and whether it was playing (then it plays on, from any of these places)
   */
  private sent: { to: number; from: number | null; via: number[]; mono: number; moving: boolean } | null = null;
  /**
   * R6 (v2): where the engine itself last put this player's video (a cue, a load or a seek: the player may still
   * answer with the place before it); a new player has it at the beginning (Stage)
   */
  private putAt = 0;
  /**
   * R6 (v2): since when a start without a seek loads this video for the first time (mono ms; a seek on the way
   * begins the wait anew); 0: none does. It ends with PLAYING, a pause, another video or another player.
   */
  private openingSince = 0;
  /** R6 (v2): the video has neither played nor paused since it was put into this player: wherever it comes up, nobody scrubbed there */
  private unplayed = false;
  /** R8 (v2): the player was told to play and has neither played nor been stopped since: the tick then tries again, else it starts it */
  private tried = false;
  /** R6 (v2): the player was told to play this video before, wherever it was cued since */
  private begun = false;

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
    return {
      cold: this.est.cold.value(),
      resume: this.est.resume.value(),
      resumeSeek: this.est.resumeSeek.value(),
      afterSeek: this.est.afterSeek.value(),
    };
  }

  /** R1 (v2 only): a real seek moved this paused player */
  private noteSeek(type: SeekType, by: string, dist: number): void {
    if (this.v2) this.lastSeek = { type, by, mono: this.mono(), dist };
  }

  /** R1 (v2): what a start without a seek of its own is expected to be now: slow while within the learned window of a seek */
  private resumeKind(): "resume" | "afterSeek" {
    const k = this.lastSeek;
    return k && this.mono() - k.mono < this.seekWindow.value() ? "afterSeek" : "resume";
  }

  /** H3/R3 (v2): time this start until PLAYING, and record it */
  private beginStart(
    by: "own" | "remote",
    kind: StartKind,
    seekTo: number | null,
    lead: number,
    from: Found,
    sender: StartRecord["sender"] = null,
  ): void {
    this.endStart("restart");
    const mono = this.mono();
    const k = this.lastSeek;
    const rec: StartRecord = {
      at: this.o.now(),
      by,
      eventId: this.shared?.eventId ?? null,
      kind,
      st: from.st,
      t: from.t,
      seekTo,
      seek: k ? { type: k.type, by: k.by, sinceMs: mono - k.mono, dist: k.dist } : null,
      windowMs: this.seekWindow.value(),
      lead,
      resume: this.est.resume.value(),
      ms: null,
      slow: null,
      pool: null,
      end: null,
      blocked: null,
      sender,
      late: null,
      off: null,
      aligned: null,
      stop: null,
      left: null,
      agreed: null,
      retries: [],
      shown: null,
      skipped: null,
      ...(this.atEnd(from.st) ? { settled: null } : {}),
      readings: [{ ms: 0, loaded: from.loaded, tickDelay: null }],
    };
    this.compared = false;
    this.rec = rec;
    this.starts.push(rec);
    if (this.starts.length > START_RECORDS) this.starts.shift();
    const waits = this.player !== null && this.loading(this.player);
    // a paused player has its video ready, that is what a resume is; a cold one is to load it
    const earlier = kind === "cold" && (from.ran || (from.loaded ?? 0) > 0);
    this.startIssued = this.measuring = { kind, mono, rec, waits, earlier, away: this.hidden() ? 0 : null, held: false };
    if (kind === "cold" && seekTo === null) this.openingSince = mono;
  }

  /** v2: the start being timed ended before PLAYING, so it teaches nothing (a no-op outside v2) */
  private endStart(end: StartEnd): void {
    if (end !== "retry") this.measuring = null;
    this.replaying = null;
    const s = this.startIssued;
    if (!s) return;
    s.rec.end = end;
    this.startIssued = null;
  }

  /**
   * v2: the player as a start finds it; `st` and `t` (ownTime()) as read before its commands. One that says CUED has
   * loaded nothing since, except in the moment after it was told to play, when it still says so.
   */
  private found(p: Commanded, st: number, t: number | null): Found {
    const since = this.loadSince;
    const ran = since !== null && this.mono() - since > AT_ONCE_MS && (st !== PS.CUED || this.tried);
    return { st, t, loaded: this.loadedNow(p), ran };
  }

  /** v2: what the player says is loaded (0..1); null: it gives no number, or still the one of the video before */
  private loadedNow(p: Commanded): number | null {
    return this.cueing ? null : (p.loadedFraction?.() ?? null);
  }

  /**
   * v2: one check of a start under way: what is loaded, and how much later than planned the check
   * runs. The page's timer does not say when it was planned, only that it is due TICK_MS after the
   * check before; so there is no number for the first check after the page was hidden (its timers
   * are slowed down, or stand still), nor for one that comes sooner than that. A number is the
   * least it can have been: the browser may count from a little before the check before ran
   * (WebKit), or from when that one was due (Chromium: too small where two in a row are late).
   * A start under which one came late is marked (`held`), in sight or not: see wasAway().
   */
  private readStart(): void {
    const away = this.hidden();
    const m = this.mono();
    const last = this.lastTick;
    const q = this.measuring;
    if (q && this.heldUp(q, m)) q.held = true;
    this.checked = m;
    this.lastTick = away ? null : m;
    const p = this.player;
    if (!q || away || !p || !p.ready() || q.rec.readings.length >= START_READINGS) return;
    const late = last === null ? null : m - last - TICK_MS;
    const tickDelay = late === null || late < -TICK_EARLY_MS ? null : Math.max(0, late);
    q.rec.readings.push({ ms: m - q.mono, loaded: this.loadedNow(p), tickDelay });
  }

  /** v2: the player shows PLAYING: that ends the measurement of the start under way, also of one that was given again; `loading`: see wasAway() */
  private startShown(p: Commanded, m: number, loading: number): void {
    const q = this.measuring;
    if (!q) return;
    this.measuring = null;
    q.rec.readings.push({ ms: m - q.mono, loaded: this.loadedNow(p), tickDelay: null });
    if (q.rec.end !== "retry") return;
    q.rec.shown = m - q.mono;
    q.rec.skipped = this.wasAway(q, loading) ? "hidden" : "retry";
  }

  /** v2: at `m` (mono ms) the next check is late, counted from the last one, or from the start if that came later */
  private heldUp(s: Timed, m: number): boolean {
    return m - Math.max(this.checked, s.mono) > TICK_HELD_MS;
  }

  /**
   * v2: the page was hidden while the start was under way, so its time is not the player's.
   * `loading`: since when the player has said BUFFERING, up to its PLAYING (mono ms; 0: it did not).
   * A first load that said so from before the page was hidden has gone on all the while, and its
   * time counts, if the page went on as well, its checks on time: held up, it may have heard late
   * what happened. On a computer (with an iPhone's user agent) the load went on if the page was
   * hidden before YouTube asked for the video's data, else YouTube ended it and said UNSTARTED;
   * and a page hidden for more than about half a second was held up.
   */
  private wasAway(s: Timed, loading: number): boolean {
    if (this.hidden()) return true;
    if (s.away === null) return false;
    const wentOn = s.kind === "cold" && loading > 0 && loading <= s.away;
    return !wentOn || s.held || this.heldUp(s, this.mono());
  }

  /**
   * R6 (v2): the player stands at the very beginning of its video: it is cued and gives that time
   * itself, and the engine's own last cue was there too (for about 200 ms after one YouTube still
   * answers with the video and the position before it). `t`: ownTime(). Where a signed-in account
   * comes up nevertheless (YouTube may resume it) is seen once it plays, and corrected as any drift.
   */
  private atBeginning(st: number, t: number | null): boolean {
    return this.v2 && st === PS.CUED && t === 0 && this.putAt === 0;
  }

  /**
   * v2: the player stands at the end of its video. One that has not played here has not ended either: for 160 to
   * 320 ms after a cue YouTube still answers for the video before (on a computer), and that end is the other one's.
   */
  private atEnd(st: number): boolean {
    return st === PS.ENDED && !this.unplayed;
  }

  /** v2: how long a start from the end of the video is expected to take (s): by such starts alone, whatever first loads take */
  private replayLead(): number {
    return Math.max(0, this.replayEst.value());
  }

  /** R6 (v2): how long a cold start from this state is expected to take (s): the trial value is for a video's first start only */
  private coldLead(st: number): number {
    if (this.atEnd(st)) return this.replayLead();
    const again = this.begun || st === PS.ENDED;
    return again && !this.est.cold.learned ? COLD_AGAIN_S : this.est.cold.value();
  }

  /** R6 (v2): the time the player itself gives (s); null: it gives none, so nobody knows where it stands */
  private ownTime(p: Commanded): number | null {
    return p.timeKnown?.() === false ? null : p.currentTime();
  }

  /** ?debug=1: the time for the measurements (s); R8 (v2): null, not 0, when the player gives none */
  private shownTime(p: Commanded): number | null {
    return this.v2 ? this.ownTime(p) : p.currentTime();
  }

  /**
   * H3 + R1 (v2): the start showed PLAYING after `ms`. Its kind learns from it, except a start
   * without a seek of its own after a real seek: more than the threshold slower than a
   * resume, it teaches afterSeek, otherwise resume, and the window learns from it.
   * R5: a seek of the engine's own may load under such a start as well (the tick gave seek and
   * play as the page came back, and the page starts it once more; a small alignment while
   * paused): a slow one then teaches the start with a seek, not the resume.
   * A time that is not what a start of its kind takes teaches nothing, and what was learned stays:
   * the page was hidden meanwhile (`away`), the browser had refused the start and the user's tap
   * made it play, or a cold start's video had begun to load before it (`s.earlier`): on a computer
   * YouTube's player showed PLAYING mostly 30 to 290 ms after such a start, and 400 ms or more
   * after a first one, which would then be planned with that. Nor does one that found the player at the
   * end of the video before (atEnd): it is that one that showed PLAYING.
   * A start from the end of the video is measured once it plays steadily (replayDone), and teaches
   * its own pool.
   */
  private learnStart(s: Timed, ms: number, away: boolean): void {
    const rec = s.rec;
    rec.ms = ms;
    rec.end = "playing";
    const afterSeek = (s.kind === "resume" || s.kind === "afterSeek") && (rec.seek !== null || s.waits);
    const slow = afterSeek ? ms / 1000 - rec.resume > SYNC_V2.startThreshold + 1e-9 : null;
    // R5: afterSeek taken from the sender while nothing had moved this player: it made a plain resume
    const own = s.kind === "afterSeek" ? "resume" : s.kind;
    const pool: StartKind = slow === null ? own : !slow ? "resume" : rec.seek ? "afterSeek" : "resumeSeek";
    rec.slow = slow;
    // an implausible time teaches nothing, the window included (so what was learned here never plans afterSeek without a sample)
    if (away) rec.skipped = "hidden";
    else if (rec.blocked !== null) rec.skipped = "refused";
    else if (rec.settled !== undefined) {
      rec.skipped = "unsettled";
      this.replaying = s;
    } else if (rec.st === PS.ENDED) rec.skipped = "oldVideo";
    else if (s.earlier) rec.skipped = "earlierLoad";
    else if (!this.est[pool].add(ms)) rec.skipped = "implausible";
    if (rec.skipped) return;
    rec.pool = pool;
    if (slow !== null && rec.seek) this.seekWindow.observe(rec.seek.sinceMs, slow);
  }

  /** v2: the player plays steadily: a start from the end of the video is measured by where that has brought it, and teaches its own pool */
  private replayDone(t: number, m: number): void {
    const s = this.replaying;
    if (!s || s.rec.seekTo === null) return;
    this.replaying = null;
    const ms = m - s.mono - (t - s.rec.seekTo) * 1000;
    s.rec.settled = ms;
    const taught = this.replayEst.add(ms);
    s.rec.pool = taught ? "replay" : null;
    s.rec.skipped = taught ? null : "implausible";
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
  private seekPlaying(p: Commanded, target: number, why: CallReason): void {
    this.endStart("seek"); // v2: a start that needs this rebuffer too is not timed
    if (LATENCY.seekLead) {
      p.seek(target + this.seekLead, why);
      // R6 (v2): how long the video's first load takes says nothing about a rebuffer
      if (!this.openingSince) this.seekIssuedAt = this.mono();
    } else p.seek(target, why);
  }

  /** R5 (v2 only): the same player, noting where the engine itself sends it */
  private noted(p: Commanded): Commanded {
    return {
      ready: () => p.ready(),
      loadVideo: (id, start, autoplay, why) => {
        this.sent = this.aligning = null;
        this.putAt = start;
        this.openingSince = 0;
        this.unplayed = true;
        this.tried = autoplay;
        this.loadSince = autoplay ? this.mono() : null;
        this.cueing = !autoplay;
        this.begun = autoplay || (this.begun && p.videoId() === id);
        p.loadVideo(id, start, autoplay, why);
      },
      play: (why) => {
        this.tried = this.begun = true;
        this.loadSince ??= this.mono();
        p.play(why);
      },
      pause: (why) => {
        this.openingSince = 0;
        this.tried = false;
        p.pause(why);
      },
      seek: (t, why) => {
        if (this.openingSince) this.openingSince = this.mono(); // it loads there now
        this.putAt = t;
        const from = p.currentTime();
        const mono = this.mono();
        this.loadSince ??= mono;
        const k = this.sent; // it may show later than this one is given
        this.sent = { to: t, from, via: k ? [...k.via, k.to] : [], mono, moving: p.state() === PS.PLAYING };
        this.aligning = null; // one more seek: how long an alignment takes cannot be told any more
        // what showed before this seek (an earlier one of ours, say) is no scrub any more
        if (this.last) this.last = { t: from, m: mono, st: p.state() };
        p.seek(t, why);
      },
      currentTime: () => p.currentTime(),
      timeKnown: () => p.timeKnown?.() !== false,
      loadedFraction: () => p.loadedFraction?.() ?? null,
      duration: () => p.duration(),
      state: () => p.state(),
      videoId: () => p.videoId(),
    };
  }

  /**
   * R5 (v2): a seek of the engine's own is still loading (`t`: the time the player shows). YouTube
   * reports one on a paused or buffering player only once the new position has loaded.
   */
  private loading(p: Commanded, t = p.currentTime()): boolean {
    if (!this.unseen(t)) return false;
    const st = p.state();
    return st === PS.PAUSED || st === PS.BUFFERING;
  }

  /**
   * R5 (v2): where the player stands: until such a seek has loaded, where it was sent, so a play
   * in that moment starts from there on both phones, and the next +10 s counts from there.
   */
  private standing(p: Commanded, t = p.currentTime()): number {
    return this.loading(p, t) ? this.sent!.to : t;
  }

  /**
   * R5 (v2): the engine's own last seek does not show yet: the time is still nearer to where the
   * player was (a report from just before the seek may differ a little, the PAUSED of a pause
   * given with it too), or to where a seek before it went. A player that was playing has moved on
   * since, and YouTube may report nothing at all when it had the new position buffered. After 5 s
   * YouTube has ignored it.
   */
  private unseen(t: number): boolean {
    const k = this.sent;
    if (!k || k.from === null) return false;
    const ms = this.mono() - k.mono;
    const on = k.moving ? ms / 1000 : 0;
    const off = (x: number) => Math.max(x - t, t - x - on, 0);
    return ms < SEEK_SHOWS_MS && Math.min(...[k.from, ...k.via].map(off)) < off(k.to);
  }

  /**
   * R5 (v2), every tick: whether the player now shows where the engine's own last seek went (it
   * may show it late, after a slow load even seconds later, and a start's seek may aim more than
   * `seekAway` ahead of the room): then this jump is not the user's. Only a player that has played
   * since can be further on. Only once per seek, so every later scrub counts; where an earlier one
   * went may show first (+10 s tapped twice).
   */
  private landed(t: number, m: number): boolean {
    const k = this.sent;
    if (!k) return false;
    if (this.unseen(t)) {
      const i = k.via.findIndex((x) => Math.abs(t - x) < TUNING.jump);
      if (i < 0) return false;
      this.sent = { ...k, from: t, via: k.via.slice(i + 1) };
      return true;
    }
    const on = k.from === null ? (m - k.mono) / 1000 : 0;
    const there = t > k.to - TUNING.jump && t < k.to + on + TUNING.jump;
    if (there) this.sent = null;
    return there;
  }

  /**
   * R5 (v2): the play we hold came again, from the other phone. With a measured start that this
   * phone did not have: it goes by it from now on, and says so by sending it back. Our own play
   * with the start we measured: once the other phone says that it goes by it, this one may as
   * well. Without the start this phone has, or from the sender without a word that ours came
   * back: one of the two never got there (someone was offline), so it is sent again. The default
   * mode and other versions never say so (they may send it back as they hold it, when we
   * reconnect): against them this phone stays on `at`, as before R5.
   * What is sent here has the measured start, and what a phone that goes by it sends says so as
   * well: nothing answers that, so two phones never keep a message going.
   */
  private hearStart(s: PlaybackState, source: string): void {
    const held = this.shared;
    if (!held || held.eventId !== s.eventId || source === "db") return;
    const own = held.device === this.o.device;
    const known = held.start?.began;
    const note = startNote(s, held.at);
    const agrees = s.start?.heard === true;
    if (known === undefined) {
      if (own || note?.began === undefined) return;
      this.shared = { ...held, start: note };
      this.o.announce?.(this.shared);
    } else if (s.start?.began === undefined || (!own && !agrees)) {
      this.o.announce?.(held);
    } else if (own && agrees && note?.began === known && !this.agreed) {
      this.agreed = true;
      this.compared = false; // our timeline moves now, and our player may have been put on the plan since (it stalled, the page was away)
      this.told(held, { agreed: true });
    }
  }

  /**
   * R6 (v2): the other phone's first start, whose measured start has not come yet. When both load
   * for about as much longer than planned as the drift limit allows, the sender is just within it
   * and tells where it really began; this phone, a little later, would go back to the plan first
   * and then to the sender: two jumps. So just beyond the limit it waits one more tick for that.
   */
  private awaitsBegan(s: PlaybackState): boolean {
    return this.v2 && s.device !== this.o.device && s.start?.kind === "cold" && s.start.began === undefined;
  }

  /** R5 (v2): what became of our own Play, in its record; a later start of it here has one of its own, a play on YouTube's controls none */
  private told(s: PlaybackState, what: Partial<StartRecord>): void {
    const rec = this.starts.find((r) => r.by === "own" && r.eventId === s.eventId);
    if (rec) Object.assign(rec, what);
  }

  /**
   * R5 (v2): one start for both phones. Called while the player plays steadily, once its own
   * start has settled. The phone whose play it is measures when its player really began and
   * tells the other one; that phone compares its own start with it, once, and seeks only if it
   * is more than the start threshold off. A later start of the same play (the page came back)
   * is compared on either phone, and measured on neither. True: it moved this player.
   */
  private shareStart(p: Commanded, s: PlaybackState, t: number): boolean {
    const n = s.start;
    if (!n) return false;
    if (n.began === undefined) {
      if (!this.unmeasured) return false;
      const began = this.o.now() - (t - s.pos) * 1000;
      // further off than that, our own drift correction comes first
      if (Math.abs(began - s.at) > this.driftLimits().max * 1000) return false;
      this.unmeasured = false;
      this.shared = { ...s, start: { ...n, began } };
      this.compared = true;
      this.told(s, { late: began - s.at, agreed: false });
      this.o.announce?.(this.shared);
      return false;
    }
    if (this.compared) return false;
    this.compared = true;
    const target = this.target(s);
    const off = t - target;
    const aligned = Math.abs(off) > SYNC_V2.startThreshold + 1e-9;
    if (this.rec) Object.assign(this.rec, { late: n.began - s.at, off, aligned });
    if (!aligned) return false;
    this.driftCount = 0;
    this.aligns++;
    this.endStart("seek");
    const to = target + this.alignStop.value();
    p.seek(to, "tick:align");
    this.aligning = { to, mono: this.mono() };
    this.suppress();
    return true;
  }

  /**
   * R5 (v2): the player moves steadily again after an alignment's seek: learn how long that seek
   * stopped it, from where it is now (YouTube may report PLAYING some time after it moves again).
   */
  private alignDone(s: PlaybackState, t: number, m: number): void {
    const k = this.aligning;
    if (!k) return;
    this.aligning = null;
    const stop = m - k.mono - (t - k.to) * 1000;
    this.alignStop.add(stop);
    if (this.rec) Object.assign(this.rec, { stop, left: t - this.target(s) });
  }

  /** ?debug=1: where the room's timeline is now (s), if there is a room state */
  private roomPosition(): number | null {
    return this.shared ? this.target(this.shared) : null;
  }

  /**
   * ?debug=1 only: the same player, reporting every command it is given and the
   * first command issued for a received state.
   */
  private traced(p: Commanded): Commanded {
    const cmd = (name: "load" | "play" | "pause" | "seek", call: PlayerCall, t: number | null, why: CallReason) => {
      const mono = this.mono();
      const id = this.traceCmdFor;
      if (id) {
        this.traceCmdFor = null;
        this.o.trace?.({ type: "command", eventId: id, cmd: name, mono });
      }
      const cur = p.ready() ? this.shownTime(p) : null;
      this.o.trace?.({ type: "call", cmd: call, t, cur, room: this.roomPosition(), mono, ...(this.v2 ? { why } : {}) });
    };
    return {
      ready: () => p.ready(),
      loadVideo: (id, start, autoplay, why) => {
        cmd("load", autoplay ? "load" : "cue", start, why);
        p.loadVideo(id, start, autoplay, why);
      },
      play: (why) => {
        cmd("play", "play", null, why);
        p.play(why);
      },
      pause: (why) => {
        cmd("pause", "pause", null, why);
        p.pause(why);
      },
      seek: (t, why) => {
        cmd("seek", "seek", t, why);
        p.seek(t, why);
      },
      currentTime: () => p.currentTime(),
      timeKnown: () => p.timeKnown?.() !== false,
      loadedFraction: () => p.loadedFraction?.() ?? null,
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
      vt: ok ? this.shownTime(p) : null,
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
    const k = this.lastSeek;
    return {
      version: SYNC_V2.version,
      threshold: SYNC_V2.startThreshold,
      leads: this.leads(),
      prior: { ...SYNC_V2.prior, coldAgain: COLD_AGAIN_S },
      samples: {
        cold: this.est.cold.count,
        resume: this.est.resume.count,
        resumeSeek: this.est.resumeSeek.count,
        afterSeek: this.est.afterSeek.count,
      },
      held: this.est.resume.held,
      replay: { lead: this.replayLead(), samples: this.replayEst.count, held: this.replayEst.held },
      last: this.lastStart ? { ...this.lastStart } : null,
      window: { ms: this.seekWindow.value(), obs: this.seekWindow.observations },
      seek: k ? { type: k.type, by: k.by, sinceMs: this.mono() - k.mono, dist: k.dist } : null,
      starts: this.starts.map((r) => ({
        ...r,
        seek: r.seek ? { ...r.seek } : null,
        sender: r.sender ? { ...r.sender } : null,
        retries: [...r.retries],
        readings: r.readings.map((x) => ({ ...x })),
      })),
      current: this.rec !== null,
      aligns: this.aligns,
      alignLead: this.alignStop.value(),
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

  /**
   * R5 (v2): the play on the timeline it really has, once the sender has measured its start;
   * for our own play once the other phone goes by it as well, so the two never go by different
   * ones for long. `at` itself never changes: it orders the states, on both phones alike.
   */
  private timeline(s: PlaybackState): PlaybackState {
    const began = this.v2 && (this.agreed || s.device !== this.o.device) ? s.start?.began : undefined;
    return began === undefined ? s : { ...s, at: began };
  }

  private target(s: PlaybackState): number {
    const t = expectedPosition(this.timeline(s), this.o.now());
    const d = this.player?.duration() ?? 0;
    return d > 0 ? Math.min(t, Math.max(0, d - 0.25)) : t;
  }

  /** The player visibly shows the room's state (ends a video load's blind window early). */
  private settled(p: Commanded, s: PlaybackState): boolean {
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
    // R6 (v2): a first load says BUFFERING at 0:00, where nobody is any more once the other phone plays
    if (p && p.ready() && this.isActive(p.state()) && !this.openingSince) return Math.max(0, this.standing(p));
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
    const own = this.v2 ? this.noted(player) : player;
    this.player = this.o.trace ? this.traced(own) : own;
    this.sent = this.aligning = null;
    this.putAt = this.openingSince = 0; // R6 (v2): a new player shows its video from the beginning
    this.unplayed = this.v2;
    this.tried = this.begun = this.cueing = false;
    // v2: a new player has all of its video to load, unless YouTube's own button was pressed before the page had it
    const st = this.v2 ? player.state() : PS.CUED;
    this.loadSince = st === PS.CUED || st === PS.UNSTARTED ? null : 0;
    this.last = null;
    this.playAttempts = 0;
    this.lastSeek = null; // v2: seeks are remembered per player
    this.applyToPlayer("attach");
    this.emit();
  }

  detach(): void {
    this.player = null;
    this.last = null;
    this.endStart("detach");
    this.lastSeek = null;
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
    this.applyToPlayer("return");
  }

  /** The page went to the background: a pause caused by that is not the user's intent. */
  onHidden(): void {
    this.pauseCandidateAt = 0;
    this.unmeasured = false; // R5 (v2): the start after the return is another one
    this.replaying = null;
    this.last = null;
    this.lastTick = null;
    const q = this.measuring; // v2: a start under way
    if (q && q.away === null) q.away = this.mono();
  }

  // ---------------------------------------------------------------- inputs
  /**
   * A state that came from somewhere else (broadcast, database, peer reply).
   * Returns true when it was applied.
   */
  applyRemote(input: unknown, source: "broadcast" | "db" | "peer" = "broadcast"): boolean {
    if (!isPlaybackState(input)) return false;
    const s = input;
    if (this.seen.has(s.eventId)) {
      if (this.v2) this.hearStart(s, source);
      return false;
    }
    this.remember(s.eventId);
    // R5 (v2): the other phone may send our own play back before the database answers a reloaded
    // page: it is taken like the database copy, as a state of nobody's
    const own = s.device === this.o.device;
    if (!this.v2 && source === "broadcast" && own) return false;
    if (!isNewer(s, this.shared)) return false;
    const now = this.o.now();
    // A wrong device clock must never make a state "live in the future".
    const at = s.at > now + 3000 ? now : s.at;
    const prev = this.shared;
    this.shared = { ...s, at };
    if (this.v2) {
      if (own) this.shared.device = "";
      const note = startNote(s, at);
      if (note) this.shared.start = note;
      else delete this.shared.start;
      this.unmeasured = this.agreed = this.compared = false;
      this.rec = null;
      if (note?.began !== undefined) this.o.announce?.(this.shared);
    }
    this.pauseCandidateAt = 0;
    this.playCandidateAt = 0;
    const kind = this.o.trace ? traceKind(prev, s) : null;
    if (kind) {
      this.o.trace!({ type: "received", eventId: s.eventId, kind, source, from: s.device, at: s.at, recvNow: now, recvMono: this.mono() });
      this.traceCmdFor = s.eventId;
    }
    // R1 (v2): the other phone moved the paused room (a paused state after a paused one, same video)
    this.applyToPlayer("room", this.v2 && !!prev && prev.videoId === s.videoId && !prev.playing && !s.playing);
    if (kind) {
      this.traceCmdFor = null;
      this.expectEffect(s.eventId, s, kind);
    }
    this.emit();
    return true;
  }

  /**
   * `input`: where the action came from and when (?debug=1); our own buttons by default.
   * `startIn` (v2 only, H1): the room's timeline starts this many seconds from now;
   * `start` (v2 only, R5): what the other phone is told about it.
   */
  private commit(
    patch: Partial<Pick<PlaybackState, "videoId" | "playing" | "pos">>,
    input?: { origin: "youtube"; mono: number },
    startIn = 0,
    start?: StartNote,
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
      ...(start ? { start } : {}),
    };
    this.remember(s.eventId);
    // R5 (v2): an action of the user's, a scrub too, is over whatever the last seek left open; only our own Play or Pause
    // while that seek still loads starts from, or stops at, the place it goes to
    if (this.sent && (input || !this.player || !this.loading(this.player))) this.sent = null;
    this.aligning = null;
    this.unmeasured = start !== undefined;
    this.agreed = false;
    this.rec = null;
    this.shared = s;
    this.pauseCandidateAt = 0;
    this.playCandidateAt = 0;
    this.endStart("own"); // v2: a new room state ends the start being timed (a v2 play times its own after this)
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
    const replay = d > 0 && pos >= d - 0.5;
    if (replay) pos = 0; // finished: play again from the start
    this.hardUntil = 0; // the user acts on a player they can see: the load is over
    if (this.v2) {
      this.playV2(p, pos, replay);
      return;
    }
    this.commit({ playing: true, pos });
    this.playAttempts = 0;
    const st = p.state();
    if (st === PS.CUED || st === PS.UNSTARTED || st === PS.ENDED) p.seek(pos, "own:place");
    else if (this.startComp() && st === PS.PAUSED) p.seek(pos + this.startLead, "own:place");
    if (this.startComp()) this.playIssuedAt = this.mono();
    p.play("own:start");
    this.suppress();
  }

  /**
   * H1 (v2, w = 0): our Play starts the room's timeline when this player is expected to
   * show PLAYING (the learned latency of this kind of start), so a plain resume needs no
   * seek here. A cold player (cued, ended) and a replay from the start are still placed,
   * except (R6) one that stands at the beginning, when the room is there too.
   * R2: a paused player starts where it stands (`pos` is its own time), so only a replay
   * moves it; whether its start is a resume or comes after a seek is decided by the last
   * real seek on it (R1), and a player that stands more than `TUNING.seekAway` from the
   * paused room was scrubbed on YouTube's controls since the last 250 ms tick: that counts too.
   */
  private playV2(p: Commanded, pos: number, replay: boolean): void {
    const st = p.state();
    const t = this.ownTime(p);
    const from = this.found(p, st, t);
    const s = this.shared!;
    const cold = st === PS.CUED || st === PS.UNSTARTED || st === PS.ENDED;
    const paused = st === PS.PAUSED;
    if (paused && !replay && !s.playing && p.videoId() === s.videoId) {
      const away = Math.abs(pos - this.target(s));
      if (away > TUNING.seekAway) this.noteSeek("youtube", this.o.slot, away);
    }
    const seek = (cold && !(pos === 0 && this.atBeginning(st, t))) || (paused && replay);
    const kind: StartKind | null = cold ? "cold" : paused ? (replay ? "resumeSeek" : this.resumeKind()) : null;
    const lead = kind ? Math.min(cold ? this.coldLead(st) : this.est[kind].value(), SYNC_V2.maxLead) : 0;
    const ended = this.atEnd(st);
    const learned = kind !== null && (ended ? this.replayEst : this.est[kind]).learned;
    const note: StartNote = { ver: SYNC_V2.version, kind, lead: lead * 1000, learned };
    if (ended) note.replay = true;
    this.commit({ playing: true, pos }, undefined, lead, note);
    this.playAttempts = 0;
    if (seek) p.seek(pos, "own:place");
    if (kind) {
      this.beginStart("own", kind, seek ? pos : null, lead, from);
      this.lastStart = { by: "own", kind, seekTo: seek ? pos : null, miss: null, lead };
    }
    p.play("own:start");
    this.suppress();
  }

  pause(): void {
    const p = this.player;
    if (!p || !p.ready() || !this.shared?.videoId) return;
    const pos = this.actionPosition();
    this.hardUntil = 0;
    this.commit({ playing: false, pos });
    p.pause("own:stop");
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
    if (recue) p.loadVideo(s.videoId!, t, false, "own:seek");
    else if (s.playing && (st === PS.PLAYING || st === PS.BUFFERING)) this.seekPlaying(p, t, "own:seek");
    else {
      if (this.v2 && !s.playing) this.noteSeek("app", this.o.slot, Math.abs(t - p.currentTime()));
      p.seek(t, "own:seek");
    }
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
    this.lastSeek = null; // v2: a new video starts with no seek behind it
    this.commit({ videoId, playing: false, pos: Math.max(0, start) });
    const p = this.player;
    if (p && p.ready()) {
      p.loadVideo(videoId, Math.max(0, start), false, "own:load");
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
    if (reload) p.loadVideo(s.videoId, t, s.playing, "tap:load");
    else {
      p.seek(t, s.playing ? "tap:place" : "tap:stand");
      if (s.playing) p.play("tap:start");
    }
    this.endStart("tap"); // v2: a start after the user's tap is not timed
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
      const cur = p0 && p0.ready() ? this.shownTime(p0) : null;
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
    const loading = this.bufferingSince;
    if (st === PS.BUFFERING) {
      if (prev !== PS.BUFFERING) this.bufferingSince = this.mono();
    } else this.bufferingSince = 0;
    if (this.v2) {
      if (st === PS.BUFFERING || st === PS.PLAYING) this.loadSince ??= 0;
      if (st === PS.CUED || st === PS.PLAYING) this.cueing = false; // from now on it answers for this video
    }
    const p = this.player;
    const s = this.shared;
    if (!p || !s) return;

    if (st !== PS.PAUSED) this.pauseCandidateAt = 0;
    else this.aligning = this.replaying = null; // R5 (v2): paused on the way: that seek, or start, is not timed any more

    if (st === PS.PLAYING) {
      const m0 = this.mono();
      if (this.sent) this.sent.from = null; // R5 (v2): it plays: the time it shows is its own again
      if (this.seekIssuedAt) this.learn("seek", m0 - this.seekIssuedAt);
      if (this.playIssuedAt) this.learn("start", m0 - this.playIssuedAt);
      this.seekIssuedAt = 0;
      this.playIssuedAt = 0;
      this.startShown(p, m0, loading);
      const started = this.startIssued;
      if (started) {
        // H3 (v2): each kind of start learns only from its own starts (R1: after a seek, by how it went)
        this.startIssued = null;
        this.learnStart(started, m0 - started.mono, this.wasAway(started, loading));
      }
      this.lastSeek = null; // R1 (v2): it plays: whatever a seek left to load is loaded
      if (this.unplayed) this.last = null; // R6 (v2): wherever it comes up first, nobody scrubbed there
      this.unplayed = false;
      const first = this.openingSince > 0; // R6 (v2): it is its first load that comes up
      this.openingSince = 0;
      this.tried = false;
      this.playAttempts = 0;
      if (this.needsTap) {
        // The user tapped the video itself (or our unlock worked): rejoin the room's timeline.
        this.setNeedsTap(false);
        if (s.playing) {
          const t = this.target(s);
          if (Math.abs(p.currentTime() - t) > TUNING.driftMax / 2) p.seek(t, "player:rejoin");
          this.suppress();
        }
        return;
      }
      if (first && s.playing) {
        // R6 (v2): a load much longer than planned, or the page was away meanwhile: the room is well on. tick() would
        // move the player half a second later, and a Pause before that would take both phones back to the beginning
        const t = this.target(s);
        const d = p.duration();
        const lim = this.driftLimits().max + (this.awaitsBegan(s) ? SYNC_V2.startThreshold : 0);
        if (Math.abs(p.currentTime() - t) > lim && !(d > 0 && t >= d - 0.5)) {
          this.corrections++;
          this.seekPlaying(p, t, "player:drift");
          this.suppress();
          this.emit();
          return;
        }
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
      const note: StartNote | undefined = this.v2 ? { ver: SYNC_V2.version, kind: null, lead: 0, learned: false } : undefined;
      this.commit({ playing: true, pos: p.currentTime() }, { origin: "youtube", mono: this.playCandidateAt || m }, 0, note);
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

  /**
   * R8 (v2): YouTube says that the browser refused a start. Only recorded: the engine goes on by
   * the player's state, as without it, because no such event does not prove that nothing was refused.
   */
  onAutoplayBlocked(): void {
    if (!this.v2) return;
    const mono = this.mono();
    const r = this.replaying; // of a start from the end of the video YouTube has said PLAYING before that
    const s = this.startIssued ?? r;
    if (s && s.rec.blocked === null) s.rec.blocked = mono - s.mono;
    if (r) r.rec.skipped = "refused";
    this.replaying = null;
    const p = this.player;
    this.o.trace?.({ type: "blocked", cur: p && p.ready() ? this.shownTime(p) : null, room: this.roomPosition(), mono });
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
    if (this.v2) this.readStart();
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
      if (!settling) this.applyToPlayer("tick");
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
    // R6 (v2): the first look after the page was away: how much loaded meanwhile nobody knows, so the wait begins anew
    if (!L && this.openingSince) this.openingSince = m;
    // R5 (v2): the engine's own seek shows only now; R6: a first load may come up elsewhere, on its own
    const ours = this.landed(t, m) || this.unplayed || this.openingSince > 0;
    if (st === PS.PLAYING || st === PS.PAUSED) this.unplayed = false;
    if (st === PS.PLAYING) {
      this.openingSince = 0;
      this.tried = false;
    }
    if (L && !this.needsTap && this.isActive(L.st) && this.isActive(st)) {
      const dt = (m - L.m) / 1000;
      if (dt > 0 && dt < 2.5) {
        const advance = t - L.t;
        const moving = L.st === PS.PLAYING || L.st === PS.BUFFERING;
        const jumped = advance > (moving ? dt : 0) + TUNING.jump || advance < -TUNING.jump;
        if (jumped && !ours && Math.abs(t - target) > TUNING.seekAway) {
          let pos = t;
          if (LATENCY.seekLead && s.playing && st === PS.BUFFERING) {
            // The scrub is still rebuffering: publish the timeline this player will
            // actually follow (it resumes at t after the remaining rebuffer), so
            // the partner, who aims ahead by its own rebuffer, lands next to us.
            const waited = this.bufferingSince ? (m - this.bufferingSince) / 1000 : 0;
            pos = Math.max(0, t - Math.max(0, this.seekLead - waited));
          }
          // R1 (v2): a scrub of the paused player, seen now (it happened after L.m)
          if (!s.playing) this.noteSeek("youtube", this.o.slot, Math.abs(advance));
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
        // R5 (v2): it moved in real time since the last tick, so its time can be trusted
        const steady = L !== null && L.st === PS.PLAYING && Math.abs(t - L.t - (m - L.m) / 1000) <= STEADY_S;
        if (this.v2 && steady) {
          this.replayDone(t, m);
          this.alignDone(s, t, m);
          if (!atEnd && this.shareStart(p, s, t)) return;
        }
        const drift = t - target;
        this.lastDrift = drift;
        const lim = this.driftLimits();
        if (Math.abs(drift) > lim.max && !atEnd) {
          this.driftCount++;
          const cooled = !LATENCY.drift || m - this.lastCorrectionAt >= LATENCY.driftCooldownMs;
          const strikes = lim.strikes + (this.awaitsBegan(s) && Math.abs(drift) <= lim.max + SYNC_V2.startThreshold ? 1 : 0);
          if (this.driftCount >= strikes && cooled) {
            this.driftCount = 0;
            this.corrections++;
            this.lastCorrectionAt = m;
            this.seekPlaying(p, target, "tick:drift");
            this.suppress();
            this.emit();
          }
        } else {
          this.driftCount = 0;
        }
      } else if (st === PS.BUFFERING) {
        this.driftCount = 0;
        // R6 (v2): the tries below are for a player that says it has not started; this one never will by itself
        if (this.openingSince && m - this.openingSince >= OPENING_MS) this.setNeedsTap(true);
      } else if (!atEnd && !this.needsTap) {
        if (this.playAttempts < TUNING.playAttempts) {
          this.playAttempts++;
          // R5 (v2): a start like any other to compare (when the page comes back, the tick is often first)
          this.compared = false;
          this.rec = this.startIssued?.rec ?? null;
          // v2: a start sent ahead on purpose, and the room is not there yet: sending it back would undo the plan
          const sentTo = this.rec?.seekTo ?? null;
          const early = sentTo !== null && Math.abs(t - sentTo) <= LATENCY.pausedAlign && t > target;
          this.endStart("retry"); // v2: a retried start is not timed
          // v2: but still measured (its time is that of the reading this same check took)
          if (this.measuring) this.measuring.rec.retries.push(this.checked - this.measuring.mono);
          const tried = this.tried;
          if (Math.abs(t - target) > 0.5 && !early) p.seek(target, tried ? "tick:retry" : "tick:place");
          p.play(tried ? "tick:retry" : "tick:start");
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
        p.pause("tick:stop");
        this.suppress(800);
      } else if (st === PS.PAUSED && Math.abs(t - s.pos) > TUNING.driftMax) {
        p.seek(s.pos, "tick:stand");
        this.suppress(800);
      }
    }
  }

  // ------------------------------------------------------------- applying
  /** `by`: what made it necessary (R8); `remoteSeek` (v2 only): the state is the other phone's seek in the paused room (R1). */
  private applyToPlayer(by: Applied, remoteSeek = false): void {
    const p = this.player;
    const s = this.shared;
    if (!p || !p.ready() || !s || !s.videoId) return;
    const target = this.target(s);

    if (p.videoId() !== s.videoId) {
      p.loadVideo(s.videoId, target, s.playing, `${by}:load`);
      this.endStart("load"); // v2: a video load is not a timed start
      this.lastSeek = null;
      this.compared = false; // R5 (v2): but one to compare
      this.rec = null;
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
        // H2 (v2): seek only when the player would start more than the threshold off;
        // R1: soon after a real seek its start is predicted with the afterSeek latency
        const lead = { ...this.leads(), cold: this.coldLead(st) };
        let as = this.resumeKind();
        // the note is for the other phone: when our own play is started here once more, this
        // phone goes by what it knows now
        const n = s.device === this.o.device ? undefined : s.start;
        if (n?.kind) {
          const joins = n.began !== undefined; // the sender plays already
          // R5: this phone makes the sender's start, whatever it has learned itself: a paused
          // player is just started, and sent ahead only when the play came more than the
          // threshold late.
          if (!joins) {
            as = n.kind === "afterSeek" ? "afterSeek" : "resume";
            lead[as] = n.lead / 1000;
          }
          // Where the sender seeks too (a cued player, a replay), this phone's own latency aims
          // its seek only when both have learned theirs: if either page is new, a difference
          // between them says nothing about the phones. A phone that joins later goes by its
          // own as soon as it has one. A start from the end of the video and a first load are two
          // different things: there each phone goes by its own, learned or not.
          const ended = this.atEnd(st);
          const alike = ended === (n.replay === true);
          const mine = ended ? this.replayEst : this.est[n.kind];
          if (alike && (!mine.learned || (!joins && !n.learned))) lead[n.kind] = n.lead / 1000;
        }
        const own = this.ownTime(p);
        const from = this.found(p, st, own);
        const plan = planStart({
          st,
          // without a note (another version) everything is as before R5: that phone starts from what its player still shows
          t: s.start ? this.standing(p, t) : t,
          s: this.timeline(s),
          now: this.o.now(),
          duration: p.duration(),
          lead,
          threshold: SYNC_V2.startThreshold,
          resumeKind: as,
          atBeginning: this.atBeginning(st, own),
        });
        if (plan.seekTo !== null) p.seek(plan.seekTo, `${by}:place`);
        const sender: StartRecord["sender"] = n ? { kind: n.kind, lead: n.lead, learned: n.learned } : null;
        if (sender && n?.replay) sender.replay = true;
        this.beginStart("remote", plan.kind, plan.seekTo, lead[plan.kind], from, sender);
        this.lastStart = { by: "remote", ...plan, lead: lead[plan.kind] };
      } else if (this.startComp() && st === PS.PAUSED) {
        const goal = target + this.startLead;
        if (Math.abs(t - goal) > 0.05) p.seek(goal, `${by}:place`);
        this.playIssuedAt = this.mono();
      } else if (by === "return" && this.openingSince && st === PS.BUFFERING) {
        // R6 (v2): its first load runs for the play that is held (a newer one sends it on as it arrives). A seek may
        // begin it anew, and makes it look like a refused start; it is moved as soon as it plays
        return;
      } else if (Math.abs(t - target) > this.driftLimits().max / 2 || !this.isActive(st)) {
        if (moving) this.seekPlaying(p, target, `${by}:follow`);
        else p.seek(target, `${by}:place`);
      }
      if (st !== PS.PLAYING && st !== PS.BUFFERING) {
        p.play(`${by}:start`);
        this.playAttempts++;
      }
    } else {
      this.endStart("pause"); // v2: the start was cancelled
      if (this.needsTap) this.setNeedsTap(false);
      // R6 (v2): a player told to play may still say CUED, PAUSED or, for its whole first load, UNSTARTED: it
      // would come up seconds later, and pass for a play on YouTube's own controls
      const opens = this.openingSince > 0; // a first load that says BUFFERING; the pause ends it
      if (st === PS.PLAYING || st === PS.BUFFERING || (this.v2 && this.tried)) p.pause(`${by}:stop`);
      const stands = this.standing(p, t); // R5 (v2): an own seek still loading counts
      if (Math.abs(stands - target) > LATENCY.pausedAlign) {
        // seekTo() on a cued video starts playback, so re-cue at the position instead.
        if (st === PS.CUED || st === PS.UNSTARTED || opens) {
          p.loadVideo(s.videoId, target, false, `${by}:stand`);
          this.suppress(TUNING.suppressMs, true);
          return;
        }
        // R1 (v2): the other phone's seek is a real seek here too; P5's own small alignments are not
        if (remoteSeek) this.noteSeek("room", s.by, Math.abs(target - stands));
        p.seek(target, `${by}:stand`);
      }
    }
    this.suppress();
  }
}
