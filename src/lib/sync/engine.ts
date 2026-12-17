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

  constructor(private readonly o: EngineOptions) {}

  // ------------------------------------------------------------------ utils
  private mono(): number {
    return this.o.mono ? this.o.mono() : performance.now();
  }

  private hidden(): boolean {
    return this.o.hidden ? this.o.hidden() : false;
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
    this.player = player;
    this.last = null;
    this.playAttempts = 0;
    this.applyToPlayer();
    this.emit();
  }

  detach(): void {
    this.player = null;
    this.last = null;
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
    this.shared = { ...s, at };
    this.pauseCandidateAt = 0;
    this.applyToPlayer();
    this.emit();
    return true;
  }

  private commit(patch: Partial<Pick<PlaybackState, "videoId" | "playing" | "pos">>): PlaybackState {
    const prev = this.shared;
    const s: PlaybackState = {
      videoId: patch.videoId !== undefined ? patch.videoId : (prev?.videoId ?? null),
      playing: patch.playing ?? prev?.playing ?? false,
      pos: Math.max(0, patch.pos ?? (prev ? this.target(prev) : 0)),
      // strictly newer than whatever we currently hold, so our action wins locally and remotely
      at: Math.max(this.o.now(), (prev?.at ?? 0) + 1),
      eventId: this.o.newId(),
      by: this.o.slot,
      device: this.o.device,
    };
    this.remember(s.eventId);
    this.shared = s;
    this.pauseCandidateAt = 0;
    this.o.publish(s);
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
    this.commit({ playing: true, pos });
    this.playAttempts = 0;
    const st = p.state();
    if (st === PS.CUED || st === PS.UNSTARTED || st === PS.ENDED) p.seek(pos);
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
    this.playAttempts = 0;
    this.unlockTried = true;
    this.suppress(1500, reload);
    if (!s.playing) this.setNeedsTap(false);
    this.emit();
  }

  // ------------------------------------------------------ player callbacks
  onPlayerState(st: number): void {
    const prev = this.lastPlayerState;
    this.lastPlayerState = st;
    const p = this.player;
    const s = this.shared;
    if (!p || !s) return;

    if (st !== PS.PAUSED) this.pauseCandidateAt = 0;

    if (st === PS.PLAYING) {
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
      }
      return;
    }

    if (st === PS.PLAYING && !s.playing) {
      // Play pressed on the YouTube controls.
      this.commit({ playing: true, pos: p.currentTime() });
      return;
    }

    if (st === PS.PAUSED && s.playing && (prev === PS.PLAYING || prev === PS.BUFFERING) && !this.needsTap) {
      // Possibly a pause on the YouTube controls; confirmed in tick() so that
      // short pauses while scrubbing or iOS backgrounding are not broadcast.
      this.pauseCandidateAt = m;
      return;
    }

    if (st === PS.ENDED && s.playing) {
      const d = p.duration();
      this.commit({ playing: false, pos: d > 0 ? d : p.currentTime() });
    }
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
      } else if (m - this.pauseCandidateAt >= TUNING.pauseConfirmMs) {
        this.pauseCandidateAt = 0;
        this.commit({ playing: false, pos: t });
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
          this.commit({ pos: t, playing: s.playing });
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
        if (Math.abs(drift) > TUNING.driftMax && !atEnd) {
          this.driftCount++;
          if (this.driftCount >= TUNING.driftStrikes) {
            this.driftCount = 0;
            this.corrections++;
            p.seek(target);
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
      if (st === PS.PLAYING || st === PS.BUFFERING) {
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
      this.playAttempts = s.playing ? 1 : 0;
      this.suppress(TUNING.loadSuppressMs, true);
      return;
    }

    const st = p.state();
    const t = p.currentTime();
    if (s.playing) {
      if (this.needsTap) return; // wait for the user's tap; keep the banner up
      if (Math.abs(t - target) > TUNING.driftMax / 2 || !this.isActive(st)) p.seek(target);
      if (st !== PS.PLAYING && st !== PS.BUFFERING) {
        p.play();
        this.playAttempts++;
      }
    } else {
      if (this.needsTap) this.setNeedsTap(false);
      if (st === PS.PLAYING || st === PS.BUFFERING) p.pause();
      if (Math.abs(t - target) > 0.3) {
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
