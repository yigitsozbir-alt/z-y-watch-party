import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createYouTubeAdapter,
  describePlayerError,
  YOUTUBE_CAPS,
  youtubeFactory,
  type YTNamespace,
  type YTPlayer,
} from "../../src/lib/media/adapters/youtube";
import { loadPlayerFactory } from "../../src/lib/media/players";
import { sourceKey, type MediaPlayerEvents } from "../../src/lib/media/types";
import { PS, SyncEngine, type PlaybackState } from "../../src/lib/sync/engine";

const VID = "dQw4w9WgXcQ";
const VID_2 = "9bZkp7q19f0";

/** A YouTube IFrame player that logs every call; answers are set by the test. */
function ytPlayer(answers: Partial<Record<"time" | "duration" | "state", unknown>> = {}) {
  const log: unknown[][] = [];
  const player = {
    loadVideoById: (a: unknown) => log.push(["loadVideoById", a]),
    cueVideoById: (a: unknown) => log.push(["cueVideoById", a]),
    playVideo: () => log.push(["playVideo"]),
    pauseVideo: () => log.push(["pauseVideo"]),
    seekTo: (t: number, ahead: boolean) => log.push(["seekTo", t, ahead]),
    getCurrentTime: () => answers.time as number,
    getDuration: () => answers.duration as number,
    getPlayerState: () => answers.state as number,
    getVideoData: () => ({ title: "Bir video", video_id: VID }),
    destroy: () => log.push(["destroy"]),
  } satisfies YTPlayer;
  return { player, log };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("YouTube adapter (MediaPlayerAdapter)", () => {
  it("sends every command to the IFrame API as before the move", () => {
    const { player, log } = ytPlayer();
    const a = createYouTubeAdapter(player, null);
    a.load({ kind: "youtube", id: VID }, -3, true);
    a.load({ kind: "youtube", id: VID_2 }, 12.5, false);
    a.loadVideo(VID, 30, false); // the engine's call: the same as load()
    a.play();
    a.pause();
    a.seek(-1);
    a.seek(42.5);
    expect(log).toEqual([
      ["loadVideoById", { videoId: VID, startSeconds: 0 }],
      ["cueVideoById", { videoId: VID_2, startSeconds: 12.5 }],
      ["cueVideoById", { videoId: VID, startSeconds: 30 }],
      ["playVideo"],
      ["pauseVideo"],
      ["seekTo", 0, true],
      ["seekTo", 42.5, true],
    ]);
  });

  it("reads time, duration and state defensively", () => {
    const odd = createYouTubeAdapter(ytPlayer({ time: Number.NaN, duration: Number.POSITIVE_INFINITY, state: "x" }).player, VID);
    expect([odd.currentTime(), odd.duration(), odd.state()]).toEqual([0, 0, -1]);
    const fine = createYouTubeAdapter(ytPlayer({ time: 12.25, duration: 600, state: PS.PAUSED }).player, VID);
    expect([fine.currentTime(), fine.duration(), fine.state(), fine.title()]).toEqual([12.25, 600, PS.PAUSED, "Bir video"]);

    // a player the API already tore down throws: nothing escapes
    const broken = new Proxy({} as YTPlayer, {
      get: () => () => {
        throw new Error("gone");
      },
    });
    const b = createYouTubeAdapter(broken, VID);
    expect(() => {
      b.load({ kind: "youtube", id: VID }, 0, true);
      b.play();
      b.pause();
      b.seek(1);
      b.destroy();
    }).not.toThrow();
    expect([b.currentTime(), b.duration(), b.state(), b.title()]).toEqual([0, 0, -1, ""]);
  });

  it("says what it is: kind, capabilities and one key for the loaded source", () => {
    const a = createYouTubeAdapter(ytPlayer().player, null);
    expect(a.kind).toBe("youtube");
    expect(a.caps).toEqual({ control: true, time: true, events: true, rate: false });
    expect(a.caps).toBe(YOUTUBE_CAPS);
    expect(a.sourceKey()).toBeNull();
    expect(a.videoId()).toBeNull();
    a.load({ kind: "youtube", id: VID }, 0, false);
    expect(a.sourceKey()).toBe(`yt:${VID}`);
    expect(a.videoId()).toBe(VID);
    expect(createYouTubeAdapter(ytPlayer().player, VID_2).sourceKey()).toBe(`yt:${VID_2}`);
    expect(sourceKey({ kind: "youtube", id: VID })).toBe(`yt:${VID}`);
  });

  it("is ready only after the player said so, and not after destroy()", () => {
    const { player, log } = ytPlayer();
    const a = createYouTubeAdapter(player, VID);
    expect(a.ready()).toBe(false);
    a.markReady();
    expect(a.ready()).toBe(true);
    a.destroy();
    expect(a.ready()).toBe(false);
    expect(log).toEqual([["destroy"]]);
  });

  it("says when YouTube gives no time: 0 is then no position (R6 of ?sync=v2)", () => {
    const at = (time: unknown) => {
      const a = createYouTubeAdapter(ytPlayer({ time }).player, VID);
      return [a.currentTime(), a.timeKnown!()];
    };
    expect(at(0)).toEqual([0, true]);
    expect(at(33.7)).toEqual([33.7, true]);
    for (const none of [undefined, null, Number.NaN, "0"]) expect(at(none)).toEqual([0, false]);
    const { player } = ytPlayer();
    player.getCurrentTime = () => {
      throw new Error("not there yet");
    };
    const broken = createYouTubeAdapter(player, VID);
    expect([broken.currentTime(), broken.timeKnown!()]).toEqual([0, false]);
  });

  it("keeps the error messages", () => {
    expect(describePlayerError(150)).toBe(describePlayerError(101));
    expect(describePlayerError(150)).toContain("izin vermiyor");
    expect(describePlayerError(100)).toBe("Video bulunamadı ya da gizli.");
    expect(describePlayerError(7)).toBe("YouTube oynatıcı hatası (7).");
  });
});

describe("YouTube player factory", () => {
  function setup() {
    vi.stubGlobal("window", { location: { origin: "https://zy.example" } });
    const made: Array<{ el: unknown; opts: ConstructorParameters<YTNamespace["Player"]>[1] }> = [];
    const created: ReturnType<typeof ytPlayer>[] = [];
    const YT = {
      Player: function (el: unknown, opts: never) {
        made.push({ el, opts });
        const p = ytPlayer();
        created.push(p);
        return p.player;
      },
    } as unknown as YTNamespace;
    const mount = { tag: "div" };
    const children: unknown[][] = [];
    const host = {
      ownerDocument: { createElement: (tag: string) => (tag === "div" ? mount : null) },
      replaceChildren: (...kids: unknown[]) => children.push(kids),
    } as unknown as HTMLElement;
    const seen: unknown[][] = [];
    const events: MediaPlayerEvents = {
      onReady: () => seen.push(["ready"]),
      onStateChange: (s) => seen.push(["state", s]),
      onError: (m) => seen.push(["error", m]),
    };
    return { YT, made, created, mount, host, children, seen, events };
  }

  it("asks YouTube for onAutoplayBlocked only when the page wants to hear of it (?debug=1&sync=v2)", () => {
    const { YT, made, host, seen, events } = setup();
    youtubeFactory(YT).create(host, { kind: "youtube", id: VID }, events);
    expect(Object.keys(made[0].opts!.events!)).toEqual(["onReady", "onStateChange", "onError"]);

    youtubeFactory(YT).create(host, { kind: "youtube", id: VID }, { ...events, onAutoplayBlocked: () => seen.push(["blocked"]) });
    const { events: heard, ...options } = made[1].opts!;
    expect(Object.keys(heard!)).toEqual(["onReady", "onStateChange", "onError", "onAutoplayBlocked"]);
    expect(options).toEqual({ ...made[0].opts, events: undefined });
    heard!.onAutoplayBlocked!({ target: {} as YTPlayer });
    expect(seen).toEqual([["blocked"]]);
  });

  it("mounts a player with the app's options, replacing what the host showed", () => {
    const { YT, made, mount, host, children, events } = setup();
    const f = youtubeFactory(YT);
    expect([f.kind, f.caps]).toEqual(["youtube", YOUTUBE_CAPS]);
    const a = f.create(host, { kind: "youtube", id: VID }, events);
    expect(children).toEqual([[mount]]);
    expect(made).toHaveLength(1);
    expect(made[0].el).toBe(mount);
    expect(made[0].opts).toEqual({
      width: "100%",
      height: "100%",
      videoId: VID,
      playerVars: { playsinline: 1, rel: 0, controls: 1, iv_load_policy: 3, enablejsapi: 1, origin: "https://zy.example" },
      events: { onReady: expect.any(Function), onStateChange: expect.any(Function), onError: expect.any(Function) },
    });
    expect([a.kind, a.videoId(), a.sourceKey(), a.ready()]).toEqual(["youtube", VID, `yt:${VID}`, false]);
  });

  it("reports in the engine's terms: ready (adapter ready first), state codes, readable errors", () => {
    const { YT, made, host, seen, events } = setup();
    const a = youtubeFactory(YT).create(host, { kind: "youtube", id: VID }, events);
    const yt = made[0].opts!.events!;
    let readyWhenTold = false;
    events.onReady = () => {
      readyWhenTold = a.ready();
      seen.push(["ready"]);
    };
    yt.onReady!({ target: {} as YTPlayer });
    yt.onStateChange!({ data: PS.BUFFERING, target: {} as YTPlayer });
    yt.onError!({ data: 150, target: {} as YTPlayer });
    expect(readyWhenTold).toBe(true);
    expect(seen).toEqual([
      ["ready"],
      ["state", PS.BUFFERING],
      ["error", describePlayerError(150)],
    ]);
  });

  it("an empty room gets an empty player", () => {
    const { YT, made, host, events } = setup();
    const a = youtubeFactory(YT).create(host, null, events);
    expect(made[0].opts!.videoId).toBeUndefined();
    expect([a.videoId(), a.sourceKey()]).toEqual([null, null]);
  });

  it("loadPlayerFactory('youtube') loads the IFrame API and returns the YouTube factory", async () => {
    const { YT } = setup();
    vi.stubGlobal("window", { location: { origin: "https://zy.example" }, YT });
    const f = await loadPlayerFactory("youtube");
    expect([f.kind, f.caps]).toEqual(["youtube", YOUTUBE_CAPS]);
  });
});

describe("the sync engine drives YouTube through the adapter", () => {
  it("cues, starts and pauses the IFrame player for remote states", () => {
    const answers: { time: number; duration: number; state: number } = { time: 0, duration: 600, state: PS.UNSTARTED };
    const { player, log } = ytPlayer(answers);
    const adapter = createYouTubeAdapter(player, null);
    adapter.markReady();
    let wall = 1_700_000_000_000;
    let n = 0;
    const engine = new SyncEngine({
      device: "dev-a",
      slot: "yigit",
      now: () => wall,
      mono: () => wall - 1_700_000_000_000 + 10_000,
      newId: () => `a-${++n}`,
      publish: () => undefined,
      schedule: () => undefined,
    });
    engine.attach(adapter); // a MediaPlayerAdapter is the engine's PlayerAdapter
    const remote = (p: Partial<PlaybackState>): PlaybackState => ({
      videoId: VID,
      playing: false,
      pos: 0,
      at: wall,
      eventId: `r-${++n}`,
      by: "zumra",
      device: "dev-b",
      ...p,
    });

    engine.applyRemote(remote({ pos: 30, playing: false }));
    expect(log).toEqual([["cueVideoById", { videoId: VID, startSeconds: 30 }]]);
    expect(adapter.sourceKey()).toBe(`yt:${VID}`);

    answers.state = PS.CUED;
    answers.time = 30;
    engine.onPlayerState(PS.CUED);
    wall += 3000;
    log.length = 0;
    engine.applyRemote(remote({ pos: 30, playing: true }));
    expect(log).toEqual([["seekTo", 30, true], ["playVideo"]]);

    answers.state = PS.PLAYING;
    engine.onPlayerState(PS.PLAYING);
    wall += 3000;
    answers.time = 33;
    log.length = 0;
    engine.applyRemote(remote({ pos: 33, playing: false }));
    expect(log).toEqual([["pauseVideo"]]);
  });
});
