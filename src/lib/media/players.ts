"use client";

import { loadYouTubeFactory } from "./adapters/youtube";
import type { MediaKind, MediaPlayerFactory } from "./types";

/** One loader per kind: a new kind does not compile until it is added here. */
const LOADERS: Record<MediaKind, () => Promise<MediaPlayerFactory>> = {
  youtube: loadYouTubeFactory,
};

/** Loads the provider's player API (once) and returns its factory. */
export function loadPlayerFactory(kind: MediaKind): Promise<MediaPlayerFactory> {
  return LOADERS[kind]();
}
