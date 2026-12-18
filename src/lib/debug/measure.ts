/**
 * ?debug=1 measurements. Splits each play / pause / seek into where its time
 * went: this phone (input -> send), the network (send -> receive), the sync
 * engine (receive -> player command) and the player (command -> it shows it).
 *
 * The receiving phone reports its share back over the room channel ("dbg"
 * broadcasts), so the sender sees the whole chain. A ping between the phones
 * measures the round trip without relying on their clocks. Nothing is stored
 * on the server; the log lives in this tab and can be copied as JSON.
 */

import type { TraceEvent, TraceKind } from "../sync/engine";

export type DebugMessage =
  | { t: "ping"; id: string; from: string }
  | { t: "pong"; id: string; to: string }
  | { t: "report"; to: string; eventId: string; net: number | null; engine: number | null; player: number | null };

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
}

export interface DebugSnapshot {
  rows: DebugRow[];
  rtt: { last: number | null; median: number | null; samples: number };
  /** the other phone answered a ping recently (it has ?debug=1 open too) */
  partnerDebug: boolean;
}

const ID_MAX = 64;
const MAX_ROWS = 50;
const SHOWN_ROWS = 20;
const RTT_SAMPLES = 20;

const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= ID_MAX;
const isMs = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 600_000;
const isMsOrNull = (v: unknown): v is number | null => v === null || isMs(v);

/** Validates a "dbg" broadcast; anything else is ignored. */
export function parseDebugMessage(p: unknown): DebugMessage | null {
  if (!p || typeof p !== "object") return null;
  const m = p as Record<string, unknown>;
  switch (m.t) {
    case "ping":
      return isId(m.id) && isId(m.from) ? { t: "ping", id: m.id, from: m.from } : null;
    case "pong":
      return isId(m.id) && isId(m.to) ? { t: "pong", id: m.id, to: m.to } : null;
    case "report":
      return isId(m.to) && isId(m.eventId) && isMsOrNull(m.net) && isMsOrNull(m.engine) && isMsOrNull(m.player)
        ? { t: "report", to: m.to, eventId: m.eventId, net: m.net, engine: m.engine, player: m.player }
        : null;
    default:
      return null;
  }
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const round = (x: number) => Math.round(x * 10) / 10;

interface RowState extends DebugRow {
  sendMono?: number;
  recvMono?: number;
  cmdMono?: number;
  /** in: the device to report back to */
  from?: string;
}

/** The row without this device's private bookkeeping (monotonic times, device ids). */
function publicRow(r: RowState): DebugRow {
  return {
    eventId: r.eventId,
    dir: r.dir,
    kind: r.kind,
    origin: r.origin,
    wall: r.wall,
    inputToSend: r.inputToSend,
    ownPlayer: r.ownPlayer,
    net: r.net,
    engine: r.engine,
    player: r.player,
    total: r.total,
  };
}

export interface DebugLogOptions {
  device: string;
  slot: string;
  send: (m: DebugMessage) => void;
  /** monotonic ms; must be the engine's clock (performance.now by default) */
  mono?: () => number;
  wall?: () => number;
  newId: () => string;
}

export class DebugLog {
  private rows: RowState[] = [];
  private rtts: number[] = [];
  private pings = new Map<string, number>();
  private lastPong = -Infinity;
  private snap: DebugSnapshot = { rows: [], rtt: { last: null, median: null, samples: 0 }, partnerDebug: false };
  private listeners = new Set<() => void>();

  constructor(private readonly o: DebugLogOptions) {}

  private mono(): number {
    return this.o.mono ? this.o.mono() : performance.now();
  }

  private wall(): number {
    return this.o.wall ? this.o.wall() : Date.now();
  }

  // ------------------------------------------------------------- store API
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): DebugSnapshot => this.snap;

  private changed(): void {
    const last = this.rtts.length ? this.rtts[this.rtts.length - 1] : null;
    this.snap = {
      rows: this.rows.slice(-SHOWN_ROWS).reverse().map(publicRow),
      rtt: { last, median: median(this.rtts), samples: this.rtts.length },
      partnerDebug: this.mono() - this.lastPong < 6000,
    };
    this.listeners.forEach((fn) => fn());
  }

  clear(): void {
    this.rows = [];
    this.rtts = [];
    this.changed();
  }

  /** Everything measured so far, to paste into a report. */
  toJSON() {
    return {
      app: "zy-debug",
      version: 1,
      createdAt: new Date(this.wall()).toISOString(),
      slot: this.o.slot,
      userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "",
      rttMs: [...this.rtts],
      rows: this.rows.map(publicRow),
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
        sendMono: e.sendMono,
      });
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
        recvMono: e.recvMono,
        from: e.from,
      });
      this.report(this.rows[this.rows.length - 1]);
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
    this.pings.set(id, this.mono());
    if (this.pings.size > 10) this.pings.delete(this.pings.keys().next().value as string);
    this.o.send({ t: "ping", id, from: this.o.device });
    this.changed();
  }

  onMessage = (payload: unknown): void => {
    const m = parseDebugMessage(payload);
    if (!m) return;
    if (m.t === "ping") {
      if (m.from !== this.o.device) this.o.send({ t: "pong", id: m.id, to: m.from });
      return;
    }
    if (m.to !== this.o.device) return;
    if (m.t === "pong") {
      const sent = this.pings.get(m.id);
      if (sent === undefined) return;
      this.pings.delete(m.id);
      const now = this.mono();
      this.rtts.push(round(now - sent));
      if (this.rtts.length > RTT_SAMPLES) this.rtts.shift();
      this.lastPong = now;
    } else {
      const r = this.row(m.eventId);
      if (!r || r.dir !== "out") return;
      r.net = m.net;
      r.engine = m.engine;
      r.player = m.player;
      r.total =
        r.inputToSend !== null && m.net !== null && m.engine !== null && m.player !== null
          ? round(r.inputToSend + m.net + m.engine + m.player)
          : null;
    }
    this.changed();
  };
}

/** True when the page was opened with ?debug=1 (browser only). */
export function debugRequested(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return new URLSearchParams(window.location.search).get("debug") === "1";
  } catch {
    return false;
  }
}
