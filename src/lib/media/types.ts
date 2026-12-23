/**
 * The players the room can drive (multi-provider plan, phase 1).
 *
 * Every provider implements one contract, MediaPlayerAdapter, and the single,
 * tested SyncEngine keeps all the sync rules: a provider only says what it can
 * do (capabilities). Phase 1 has one provider, YouTube; other kinds (files, HLS,
 * embedded pages) join together with the room's source model in later phases.
 */

import type { PlayerAdapter } from "../sync/engine";

/** What the room plays. YouTube only until the room's state stores other sources. */
export type MediaSource = { kind: "youtube"; id: string };

export type MediaKind = MediaSource["kind"];

/** What a player lets the sync engine do. Full sync needs control, time and events. */
export interface PlayerCapabilities {
  /** play / pause / seek can be applied */
  control: boolean;
  /** the current position can be read */
  time: boolean;
  /** state changes are reported */
  events: boolean;
  /** the playback rate can be nudged for a soft drift correction */
  rate: boolean;
}

/** What a mounted player reports, in the engine's terms: PS state codes and readable errors. */
export interface MediaPlayerEvents {
  onReady(): void;
  onStateChange(state: number): void;
  onError(message: string): void;
  /**
   * The provider says that the browser refused to start playback. Only asked for when given
   * (?debug=1&sync=v2); that it never comes does not prove that nothing was refused.
   */
  onAutoplayBlocked?(): void;
}

/**
 * A mounted player. It is also the engine's PlayerAdapter: until the room's state
 * carries a MediaSource, the engine keeps calling loadVideo() / videoId() with
 * YouTube ids, which mean load({ kind: "youtube", id }) and that id.
 */
export interface MediaPlayerAdapter extends PlayerAdapter {
  readonly kind: MediaKind;
  readonly caps: PlayerCapabilities;
  load(source: MediaSource, start: number, autoplay: boolean): void;
  /** the loaded source as one string for every kind ("yt:<id>"), null before anything is loaded */
  sourceKey(): string | null;
  /** the title the provider reports, "" when unknown */
  title(): string;
  /** removes the player; ready() is false afterwards */
  destroy(): void;
}

/** Makes players of one kind, once the provider's API is loaded. */
export interface MediaPlayerFactory {
  readonly kind: MediaKind;
  readonly caps: PlayerCapabilities;
  /** Mounts a player in `host` (replacing its content), showing `source` if given. */
  create(host: HTMLElement, source: MediaSource | null, events: MediaPlayerEvents): MediaPlayerAdapter;
}

/** One key format for every kind; a new kind must add its own prefix here. */
export function sourceKey(source: MediaSource): string {
  switch (source.kind) {
    case "youtube":
      return `yt:${source.id}`;
    default:
      return unknownKind(source.kind);
  }
}

function unknownKind(kind: never): never {
  throw new Error(`unknown media kind: ${String(kind)}`);
}
