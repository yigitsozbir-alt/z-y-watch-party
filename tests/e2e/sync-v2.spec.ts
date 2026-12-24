import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";

/**
 * ?debug=1&sync=v2: the start prototype (H1 + H2 + H3) in the test build (fake YouTube,
 * in-browser transport). Both phones share one browser context, as in debug-panel.spec.ts.
 */

const VIDEO = "dQw4w9WgXcQ";
const V2 = "?debug=1&sync=v2";

type Who = "Yiğit" | "Zümra";

async function login(page: Page, who: Who, query = "") {
  await page.goto(`/${query}`);
  await page.getByRole("radio", { name: who }).click();
  await page.getByLabel("Erişim kodu").fill("1234");
  await page.getByRole("button", { name: "Odaya gir" }).click();
  await expect(page.getByTestId("controls")).toBeVisible();
}

async function pair(context: BrowserContext, queries: { yigit: string; zumra: string }) {
  const yigit = await context.newPage();
  const zumra = await context.newPage();
  await login(yigit, "Yiğit", queries.yigit);
  await login(zumra, "Zümra", queries.zumra);
  await expect(yigit.getByTestId("presence-zumra")).toHaveAttribute("data-online", "true");
  await expect(zumra.getByTestId("presence-yigit")).toHaveAttribute("data-online", "true");
  return { yigit, zumra };
}

const fake = (page: Page) =>
  page.evaluate(() => window.__zyFake?.snapshot() ?? { state: -2, time: 0, videoId: null, unlocked: false });

async function openVideo(page: Page, url: string) {
  await page.getByLabel("YouTube bağlantısı").fill(url);
  await page.getByRole("button", { name: "Aç", exact: true }).click();
}

const rows = (page: Page, sel: { dir: "out" | "in"; kind: string; origin: string }) =>
  page.locator(`[data-testid="debug-row"][data-dir="${sel.dir}"][data-kind="${sel.kind}"][data-origin="${sel.origin}"]`);

const stepsOf = (row: Locator) =>
  row.locator("[data-step]").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.step!));

async function seg(row: Locator, name: string): Promise<number | null> {
  const text = (await row.locator(`[data-seg="${name}"]`).textContent()) ?? "";
  const m = /^(-?\d+) ms$/.exec(text.trim());
  return m ? Number(m[1]) : null;
}

interface EngineReading {
  startComp: boolean;
  v2?: { version: number; samples: { cold: number; resume: number; resumeSeek: number; afterSeek: number } };
}

/** the engine in the page (test builds expose it as window.__zyEngine) */
const engineOf = (page: Page) =>
  page.evaluate(() => (window as unknown as { __zyEngine: { debugInfo(): EngineReading } }).__zyEngine.debugInfo());

/** open a video, play, pause: both players end up paused (not cued) on the same position */
async function playAndPause(yigit: Page, zumra: Page) {
  await openVideo(yigit, `https://youtu.be/${VIDEO}?t=30`);
  await expect.poll(async () => (await fake(zumra)).videoId).toBe(VIDEO);
  await yigit.getByTestId("toggle-play").click();
  await expect.poll(async () => (await fake(zumra)).state).toBe(1);
  await expect.poll(async () => (await fake(yigit)).state).toBe(1);
  await yigit.waitForTimeout(500);
  await yigit.getByTestId("toggle-play").click();
  await expect.poll(async () => (await fake(zumra)).state).toBe(2);
  await expect.poll(async () => (await fake(yigit)).state).toBe(2);
  await yigit.waitForTimeout(500);
}

async function lastStart(page: Page) {
  const el = page.getByTestId("debug-v2-last");
  const [by, kind, seek, miss] = await Promise.all(["data-by", "data-kind", "data-seek", "data-miss"].map((a) => el.getAttribute(a)));
  return { by, kind, seek, miss: miss === "" || miss === null ? null : Number(miss) };
}

test.describe("?debug=1&sync=v2 start prototype", () => {
  test("both phones in v2: a resume needs no seek on either phone; the panel shows the mode, what was learned and decided", async ({
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: V2 });
    for (const page of [yigit, zumra]) {
      await expect(page.getByTestId("debug-sync")).toHaveAttribute("data-mode", "v2");
      await expect(page.getByTestId("debug-sync")).toContainText("v2 deneme (sürüm 4");
      await expect(page.getByTestId("debug-partner-sync")).toHaveAttribute("data-mode", "v2", { timeout: 8000 });
      await expect(page.getByTestId("debug-sync-mismatch")).toHaveCount(0);
      // the P4 line is replaced by the prototype's
      await expect(page.getByTestId("debug-p4")).toHaveCount(0);
      expect(await engineOf(page)).toMatchObject({ startComp: false, v2: { version: 4 } });
    }

    await playAndPause(yigit, zumra);
    await yigit.getByTestId("toggle-play").click();
    await expect.poll(async () => (await fake(zumra)).state).toBe(1);
    await expect.poll(async () => (await fake(yigit)).state).toBe(1);

    // the resume: playVideo is the first thing either player is told (H1 on Yiğit's, H2 on Zümra's)
    const sent = rows(yigit, { dir: "out", kind: "play", origin: "app" }).first();
    const received = rows(zumra, { dir: "in", kind: "play", origin: "broadcast" }).first();
    await expect.poll(() => stepsOf(sent)).toEqual(["playVideo", "BUFFERING", "PLAYING"]);
    await expect.poll(() => stepsOf(received)).toEqual(["playVideo", "BUFFERING", "PLAYING"]);
    expect(await lastStart(yigit)).toEqual({ by: "own", kind: "resume", seek: "", miss: null });
    const z = await lastStart(zumra);
    expect(z).toMatchObject({ by: "remote", kind: "resume", seek: "" });
    expect(Math.abs(z.miss!)).toBeLessThanOrEqual(300);

    // the room's timeline started after Yiğit's start latency (the 250 ms prior: his first play was
    // cold), and Zümra's network time has it added back
    const lead = Number(await received.getByTestId("debug-row-lead").getAttribute("data-lead"));
    expect(lead).toBeGreaterThan(200);
    expect(lead).toBeLessThanOrEqual(250);
    await expect.poll(() => seg(received, "net")).not.toBeNull();
    const net = (await seg(received, "net"))!;
    // the bus delivers within a millisecond or two, give or take the two pages' clock estimates;
    // without the lead added back it would be about -250 ms
    expect(net).toBeGreaterThan(-50);
    expect(net).toBeLessThan(500);

    // each kind learned apart: the first play was cold (the cued video), the second a resume
    for (const page of [yigit, zumra]) {
      await expect(page.getByTestId("debug-v2-leads")).toHaveAttribute("data-samples", "1,1,0");
      expect((await engineOf(page)).v2!.samples).toEqual({ cold: 1, resume: 1, resumeSeek: 0, afterSeek: 0 });
    }

    // the copy names the mode, what v2 learned and the other phone
    await yigit.getByRole("button", { name: "Kopyala (JSON)" }).click();
    await expect(yigit.getByTestId("debug-copy-status")).toHaveText("Kopyalandı");
    const json = JSON.parse(await yigit.evaluate(() => navigator.clipboard.readText())) as Record<string, unknown>;
    expect(json).toMatchObject({
      app: "zy-debug",
      version: 2,
      sync: "v2",
      v2: { version: 4, thresholdMs: 300, samples: { cold: 1, resume: 1, resumeSeek: 0 } },
      partnerSync: { mode: "v2", ver: 4 },
      syncMismatch: [],
    });
  });

  test("a v2 phone that would start more than 300 ms off seeks first", async ({ context }) => {
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: V2 });
    await playAndPause(yigit, zumra);
    // Zümra's paused video moves half a second on: too little for any correction
    await zumra.evaluate(() => window.__zyFake!.userSeek(window.__zyFake!.snapshot().time + 0.5));
    await zumra.waitForTimeout(600);
    expect((await fake(zumra)).state).toBe(2);

    await yigit.getByTestId("toggle-play").click();
    await expect.poll(async () => (await fake(zumra)).state).toBe(1);
    const received = rows(zumra, { dir: "in", kind: "play", origin: "broadcast" }).first();
    await expect.poll(() => stepsOf(received)).toEqual(["seekTo", "playVideo", "BUFFERING", "PLAYING"]);
    const z = await lastStart(zumra);
    expect(z).toMatchObject({ by: "remote", kind: "resumeSeek" });
    expect(z.miss!).toBeGreaterThan(300);
    expect(z.miss!).toBeLessThan(700);
    await expect(zumra.getByTestId("debug-v2-last")).toContainText("> 300 ms → seekTo(");
    // Yiğit's own resume still needed none
    const sent = rows(yigit, { dir: "out", kind: "play", origin: "app" }).first();
    await expect.poll(() => stepsOf(sent)).toEqual(["playVideo", "BUFFERING", "PLAYING"]);
  });

  test("v2 on one phone and the default start on the other is pointed out on both", async ({ context }) => {
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: "?debug=1" });
    await expect(yigit.getByTestId("debug-sync-mismatch")).toHaveAttribute("data-reasons", "mode", { timeout: 8000 });
    await expect(yigit.getByTestId("debug-sync-mismatch")).toContainText("?debug=1&sync=v2");
    await expect(yigit.getByTestId("debug-partner-sync")).toHaveText("eski başlatma, P4 açık");
    // the default phone keeps its P4 line and names what the other phone runs
    await expect(zumra.getByTestId("debug-p4")).toHaveText("açık");
    await expect(zumra.getByTestId("debug-partner-v2")).toBeVisible({ timeout: 8000 });
    await expect(zumra.getByTestId("debug-partner-p4")).toHaveText("v2 (?sync=v2)");
    await expect(zumra.getByTestId("debug-p4-mismatch")).toHaveCount(0);
    expect(await engineOf(zumra)).toEqual(expect.not.objectContaining({ v2: expect.anything() }));
  });

  test("?sync=v2 without ?debug=1 changes nothing: no panel, no debug traffic, P4 on, no v2", async ({ context }) => {
    const { yigit, zumra } = await pair(context, { yigit: "?sync=v2", zumra: "?sync=v2" });
    await zumra.evaluate(() => {
      const w = window as unknown as { __dbgSeen: number; __states: number; __starts: number };
      w.__dbgSeen = w.__states = w.__starts = 0;
      const ch = new BroadcastChannel("zy-test-bus");
      ch.onmessage = (e: MessageEvent<{ kind?: string; payload?: object }>) => {
        if (e.data?.kind === "dbg") w.__dbgSeen++;
        if (e.data?.kind !== "state") return;
        w.__states++;
        if ("start" in e.data.payload!) w.__starts++; // R5's note
      };
    });
    await playAndPause(yigit, zumra);
    await yigit.getByTestId("toggle-play").click();
    await expect.poll(async () => (await fake(zumra)).state).toBe(1);
    await yigit.waitForTimeout(2000); // longer than a v2 phone takes to measure its start
    for (const page of [yigit, zumra]) {
      await expect(page.getByTestId("debug-panel")).toHaveCount(0);
      const e = await engineOf(page);
      expect(e.startComp).toBe(true);
      expect("v2" in e).toBe(false);
    }
    expect(await zumra.evaluate(() => (window as unknown as { __dbgSeen: number }).__dbgSeen)).toBe(0);
    // the video, play, pause, play: each sent once, none with a start note
    expect(await zumra.evaluate(() => (window as unknown as { __states: number }).__states)).toBe(4);
    expect(await zumra.evaluate(() => (window as unknown as { __starts: number }).__starts)).toBe(0);
  });
});

/** R3: a start record as the engine keeps it */
interface StartRow {
  by: string;
  kind: string;
  seekTo: number | null;
  seek: { type: string; by: string; sinceMs: number; dist: number } | null;
  windowMs: number;
  lead: number;
  resume: number;
  ms: number | null;
  slow: boolean | null;
  pool: string | null;
  end: string | null;
  /** R5 */
  sender: { kind: string | null; lead: number; learned: boolean } | null;
  late: number | null;
  off: number | null;
  aligned: boolean | null;
  agreed: boolean | null;
}

interface V2Reading {
  samples: Record<string, number>;
  leads: Record<string, number>;
  window: { ms: number; obs: { gapMs: number; slow: boolean }[] };
  starts: StartRow[];
  aligns: number;
}

const v2Of = (page: Page) =>
  page.evaluate(() => (window as unknown as { __zyEngine: { debugInfo(): { v2?: V2Reading } } }).__zyEngine.debugInfo().v2!);

/** the newest start on this phone, once it has shown PLAYING */
async function lastStarted(page: Page): Promise<StartRow> {
  await expect.poll(async () => (await v2Of(page)).starts.at(-1)?.end ?? null).toBe("playing");
  return (await v2Of(page)).starts.at(-1)!;
}

/** Yiğit's +10 s in the paused room, `waitMs` (0: none) and Play; both players end up playing */
async function seekThenPlay(yigit: Page, zumra: Page, waitMs: number) {
  await yigit.getByRole("button", { name: "10 saniye ileri" }).click();
  if (waitMs > 0) await yigit.waitForTimeout(waitMs);
  await yigit.getByTestId("toggle-play").click();
  await expect.poll(async () => (await fake(zumra)).state).toBe(1);
  await expect.poll(async () => (await fake(yigit)).state).toBe(1);
}

async function pauseBoth(yigit: Page, zumra: Page) {
  await yigit.getByTestId("toggle-play").click();
  await expect.poll(async () => (await fake(zumra)).state).toBe(2);
  await expect.poll(async () => (await fake(yigit)).state).toBe(2);
  await yigit.waitForTimeout(300);
}

const seekBuffer = (page: Page, ms: number | [number, number]) => page.evaluate((x) => window.__zyFake!.setSeekBuffer(x), ms);

/** from now on, every different time the player of this page answers, in order (to a tenth of a second) */
const watchShown = (page: Page) =>
  page.evaluate(() => {
    const seen: number[] = ((window as unknown as { __shown: number[] }).__shown = []);
    const look = () => {
      const t = Math.round(window.__zyFake!.player!.getCurrentTime() * 10) / 10;
      if (seen.at(-1) !== t) seen.push(t);
    };
    look();
    setInterval(look, 20);
  });
const shown = (page: Page) => page.evaluate(() => (window as unknown as { __shown: number[] }).__shown);

test.describe("?debug=1&sync=v2: the start after a seek (R1-R4)", () => {
  test("seek while paused, wait, play: the position has loaded, the start is taught resume on both phones", async ({ context }) => {
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: V2 });
    await playAndPause(yigit, zumra);
    for (const page of [yigit, zumra]) await seekBuffer(page, 700);
    await seekThenPlay(yigit, zumra, 2000);
    for (const [page, type] of [
      [yigit, "app"],
      [zumra, "room"],
    ] as const) {
      const s = await lastStarted(page);
      expect(s).toMatchObject({ kind: "resume", seekTo: null, seek: { type, by: "yigit" }, slow: false, pool: "resume" });
      expect(s.seek!.sinceMs).toBeGreaterThan(1900);
      expect(s.ms!).toBeLessThan(400); // the fake's own 120 ms: the 700 ms load was over
      const v = await v2Of(page);
      expect(v.samples).toEqual({ cold: 1, resume: 1, resumeSeek: 0, afterSeek: 0 });
      expect(v.window).toEqual({ ms: 0, obs: [{ gapMs: s.seek!.sinceMs, slow: false }] });
      const row = page.getByTestId("debug-v2-start");
      await expect(row).toHaveAttribute("data-kind", "resume");
      await expect(row).toHaveAttribute("data-seek-type", type);
      await expect(row).toHaveAttribute("data-pool", "resume");
      await expect(row).toHaveAttribute("data-slow", "0");
      await expect(page.getByTestId("debug-v2-window")).toHaveAttribute("data-window", "0");
      await expect(page.getByTestId("debug-v2-window")).toHaveAttribute("data-window-obs", "1");
      await expect(page.getByTestId("debug-v2-window")).toHaveAttribute("data-window-slow", "0");
      await expect(page.getByTestId("debug-v2-leads")).toHaveAttribute("data-samples-after-seek", "0");
    }
    // the plain resume needed no seek on either phone (H1, H2)
    const sent = rows(yigit, { dir: "out", kind: "play", origin: "app" }).first();
    const received = rows(zumra, { dir: "in", kind: "play", origin: "broadcast" }).first();
    await expect.poll(() => stepsOf(sent)).toEqual(["playVideo", "BUFFERING", "PLAYING"]);
    await expect.poll(() => stepsOf(received)).toEqual(["playVideo", "BUFFERING", "PLAYING"]);
  });

  test("seek while paused and play at once: the slow start is taught afterSeek; then both phones expect it, and a waited one is a resume again", async ({
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: V2 });
    await playAndPause(yigit, zumra);
    for (const page of [yigit, zumra]) await seekBuffer(page, 1300);

    // 1) Play 400 ms after the seek: the 1.3 s load is not over, the start takes about 1 s
    await seekThenPlay(yigit, zumra, 400);
    const windows: number[] = [];
    for (const [page, type] of [
      [yigit, "app"],
      [zumra, "room"],
    ] as const) {
      const s = await lastStarted(page);
      expect(s).toMatchObject({ kind: "resume", seek: { type, by: "yigit" }, slow: true, pool: "afterSeek" });
      expect(s.ms!).toBeGreaterThan(600);
      expect(s.ms!).toBeLessThan(1400);
      const v = await v2Of(page);
      expect(v.samples).toEqual({ cold: 1, resume: 0, resumeSeek: 0, afterSeek: 1 });
      expect(v.leads.resume).toBe(0.25); // the slow start taught resume nothing
      expect(v.leads.afterSeek).toBeCloseTo(s.ms! / 1000, 9);
      expect(v.window.ms).toBeCloseTo(s.seek!.sinceMs + 1, 9); // just past the slow one
      windows.push(v.window.ms);
      // the panel: started as a resume (nothing learned about seeks yet), slow, so taught afterSeek
      const row = page.getByTestId("debug-v2-start");
      await expect(row).toHaveAttribute("data-kind", "resume");
      await expect(row).toHaveAttribute("data-pool", "afterSeek");
      await expect(row).toHaveAttribute("data-slow", "1");
      await expect(row).toHaveAttribute("data-end", "playing");
      await expect(row).toHaveAttribute("data-seek-type", type);
      await expect(row).toHaveAttribute("data-ms", String(Math.round(s.ms!)));
      await expect(row).toHaveAttribute("data-since-seek", String(Math.round(s.seek!.sinceMs)));
      const win = page.getByTestId("debug-v2-window");
      await expect(win).toHaveAttribute("data-window", String(Math.round(v.window.ms)));
      await expect(win).toHaveAttribute("data-window-obs", "1");
      await expect(win).toHaveAttribute("data-window-slow", "1");
      const leads = page.getByTestId("debug-v2-leads");
      await expect(leads).toHaveAttribute("data-after-seek", String(Math.round(v.leads.afterSeek * 1000)));
      await expect(leads).toHaveAttribute("data-samples-after-seek", "1");
    }
    await pauseBoth(yigit, zumra);

    // 2) Play at once, the load now varying (1.1-1.5 s): inside both windows, both phones plan the start after a seek
    for (const page of [yigit, zumra]) await seekBuffer(page, [1100, 1500]);
    await seekThenPlay(yigit, zumra, 0);
    for (const [page, type, w] of [
      [yigit, "app", windows[0]],
      [zumra, "room", windows[1]],
    ] as const) {
      const s = await lastStarted(page);
      expect(s).toMatchObject({ kind: "afterSeek", seekTo: null, seek: { type }, slow: true, pool: "afterSeek", windowMs: w });
      expect(s.seek!.sinceMs).toBeLessThan(w);
      expect(s.ms!).toBeGreaterThan(900);
      const v = await v2Of(page);
      expect(v.samples).toEqual({ cold: 1, resume: 0, resumeSeek: 0, afterSeek: 2 });
      await expect(page.getByTestId("debug-v2-start")).toHaveAttribute("data-kind", "afterSeek");
      await expect(page.getByTestId("debug-v2-start")).toHaveAttribute("data-pool", "afterSeek");
      await expect(page.getByTestId("debug-v2-start")).toHaveAttribute("data-slow", "1");
    }
    // Yiğit's phone started the room its learned afterSeek latency ahead; neither player was sent anywhere
    expect(await lastStart(yigit)).toEqual({ by: "own", kind: "afterSeek", seek: "", miss: null });
    const z = await lastStart(zumra);
    expect(z).toMatchObject({ by: "remote", kind: "afterSeek", seek: "" });
    expect(Math.abs(z.miss!)).toBeLessThanOrEqual(300);
    const sent = rows(yigit, { dir: "out", kind: "play", origin: "app" }).first();
    const received = rows(zumra, { dir: "in", kind: "play", origin: "broadcast" }).first();
    await expect.poll(() => stepsOf(sent)).toEqual(["playVideo", "BUFFERING", "PLAYING"]);
    await expect.poll(() => stepsOf(received)).toEqual(["playVideo", "BUFFERING", "PLAYING"]);
    const lead = Number(await received.getByTestId("debug-row-lead").getAttribute("data-lead"));
    expect(lead).toBeGreaterThan(600);
    await pauseBoth(yigit, zumra);

    // 3) a seek, two seconds, Play: outside the window, planned and taught as a resume
    for (const page of [yigit, zumra]) await seekBuffer(page, 700);
    await seekThenPlay(yigit, zumra, 2000);
    for (const page of [yigit, zumra]) {
      const s = await lastStarted(page);
      expect(s).toMatchObject({ kind: "resume", slow: false, pool: "resume" });
      const v = await v2Of(page);
      expect(v.samples).toEqual({ cold: 1, resume: 1, resumeSeek: 0, afterSeek: 2 });
      // the two slow starts soon after a seek and the fine one two seconds after: the boundary between
      expect(v.window.obs.map((o) => o.slow)).toEqual([true, true, false]);
      expect(v.window.ms).toBeGreaterThan(v.window.obs[0].gapMs);
      expect(v.window.ms).toBeLessThan(v.window.obs[2].gapMs);
    }

    // the copy: every start with its class, playVideo -> PLAYING, the seek before it and its pool
    await zumra.getByRole("button", { name: "Kopyala (JSON)" }).click();
    await expect(zumra.getByTestId("debug-copy-status")).toHaveText("Kopyalandı");
    const json = JSON.parse(await zumra.evaluate(() => navigator.clipboard.readText())) as {
      v2: { version: number; starts: Record<string, unknown>[]; window: { ms: number } };
    };
    expect(json.v2.version).toBe(4);
    expect(json.v2.starts.map((x) => [x.kind, x.pool, (x.lastSeek as { type: string } | null)?.type ?? null])).toEqual([
      ["cold", "cold", null],
      ["resume", "afterSeek", "room"],
      ["afterSeek", "afterSeek", "room"],
      ["resume", "resume", "room"],
    ]);
    for (const x of json.v2.starts) expect(typeof x.playingMs).toBe("number");
  });
});

test.describe("?debug=1&sync=v2: a seek in the paused room that takes long to load", () => {
  test("+10 s twice: the players answer the old time until the new one has loaded, both taps count, nothing is taken for a scrub", async ({
    context,
  }) => {
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: V2 });
    await playAndPause(yigit, zumra);
    // longer than the quiet time after a seek (1.2 s): the engine gives the same seek again, and that must not start the load again
    for (const page of [yigit, zumra]) {
      await seekBuffer(page, 2000);
      await watchShown(page);
    }
    const from = (await shown(yigit))[0];
    const later = yigit.getByRole("button", { name: "10 saniye ileri" });
    await later.click();
    await later.click();
    for (const page of [yigit, zumra]) {
      await expect.poll(async () => (await sharedOf(page)).pos).toBeCloseTo(from + 20, 0);
      // the old time, then the place both taps ask for: the first tap's place never showed
      await expect.poll(async () => (await shown(page)).length).toBeGreaterThan(1);
      expect((await shown(page))[1]).toBeCloseTo(from + 20, 0);
    }
    await yigit.waitForTimeout(600); // two ticks and more
    for (const page of [yigit, zumra]) expect(await shown(page)).toHaveLength(2);
    expect((await sharedOf(zumra)).eventId).toBe((await sharedOf(yigit)).eventId);
    expect((await sharedOf(yigit)).pos).toBeCloseTo(from + 20, 0);
    for (const page of [yigit, zumra]) await expect(rows(page, { dir: "out", kind: "seek", origin: "youtube" })).toHaveCount(0);
  });
});

/** the room state a page holds, with R5's note */
interface Held {
  eventId: string;
  playing: boolean;
  pos: number;
  at: number;
  start?: { ver: number; kind: string | null; lead: number; began?: number };
}

const sharedOf = (page: Page) =>
  page.evaluate(() => (window as unknown as { __zyEngine: { shared: Held } }).__zyEngine.shared);

/**
 * How near two phones get (ms): up to 300 ms apart is left alone, and the first seek a page makes to the
 * other phone's start is given 300 ms where this player needs 100. Reading two pages adds a few.
 */
const TOGETHER = 350;

/** how far ahead `b`'s video is of `a`'s (ms), each read on its own page and brought to the same moment */
async function ahead(a: Page, b: Page): Promise<number> {
  const read = (page: Page) =>
    page.evaluate(() => ({ t: window.__zyFake!.snapshot().time, at: performance.timeOrigin + performance.now() }));
  const [x, y] = await Promise.all([read(a), read(b)]);
  return (y.t - x.t) * 1000 - (y.at - x.at);
}

/** the sender's real start is measured, told and sent back: both pages go by it */
async function measured(yigit: Page, zumra: Page): Promise<Held> {
  await expect.poll(async () => (await sharedOf(yigit)).start?.began ?? null).not.toBeNull();
  const held = await sharedOf(yigit);
  await expect.poll(async () => (await sharedOf(zumra)).start?.began ?? null).toBe(held.start!.began!);
  await expect.poll(async () => (await v2Of(yigit)).starts.at(-1)!.agreed).toBe(true);
  return held;
}

/** how far apart the two rooms' timelines are (ms), whatever the players show */
async function roomsApart(a: Page, b: Page): Promise<number> {
  const read = (page: Page) =>
    page.evaluate(() => ({
      t: (window as unknown as { __zyEngine: { debugInfo(): { room: number } } }).__zyEngine.debugInfo().room,
      at: performance.timeOrigin + performance.now(),
    }));
  const [x, y] = await Promise.all([read(a), read(b)]);
  return (y.t - x.t) * 1000 - (y.at - x.at);
}

interface Wire {
  /** every message this late (ms) */
  delay?: number;
  /** a play sent once more (its measured start) is lost while window.__loseAgain is not false */
  loseAgain?: boolean;
  /** as the revision before sends: no note, no second message, and its number in the ping answers */
  revision?: number;
}

/** What a page sends on the room channel, as a slow or lossy network or another revision would. Call before login. */
const wire = (page: Page, o: Wire) =>
  page.addInitScript((w) => {
    const post = BroadcastChannel.prototype.postMessage;
    const sent = new Set<string>();
    BroadcastChannel.prototype.postMessage = function (m: { kind: string; payload: Record<string, unknown> }) {
      let payload = m.payload;
      if (m.kind === "state") {
        const id = payload.eventId as string;
        const again = sent.has(id);
        sent.add(id);
        if (again && w.loseAgain && (window as unknown as { __loseAgain?: boolean }).__loseAgain !== false) return;
        if (w.revision) {
          if (again) return;
          payload = { ...payload };
          delete payload.start;
        }
      }
      if (m.kind === "dbg" && payload.t === "pong" && w.revision) payload = { ...payload, ver: w.revision };
      if (w.delay) setTimeout(() => post.call(this, { ...m, payload }), w.delay);
      else post.call(this, { ...m, payload });
    };
  }, o);

async function wiredPair(context: BrowserContext, o: { yigit: Wire; zumra: Wire }) {
  const yigit = await context.newPage();
  const zumra = await context.newPage();
  await wire(yigit, o.yigit);
  await wire(zumra, o.zumra);
  await login(yigit, "Yiğit", V2);
  await login(zumra, "Zümra", V2);
  await expect(yigit.getByTestId("presence-zumra")).toHaveAttribute("data-online", "true");
  await expect(zumra.getByTestId("presence-yigit")).toHaveAttribute("data-online", "true");
  return { yigit, zumra };
}

test.describe("?debug=1&sync=v2: one start for both phones (R5)", () => {
  test("only the sender has learned slow starts after a seek: the other phone makes the same start, then joins the measured one", async ({
    context,
  }) => {
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: V2 });
    await playAndPause(yigit, zumra);
    // the histories, from a real play 0.4 s after a seek: Yiğit's phone still loads, Zümra's does not
    await seekBuffer(yigit, 1500);
    await seekThenPlay(yigit, zumra, 400);
    expect(await lastStarted(yigit)).toMatchObject({ slow: true, pool: "afterSeek" });
    expect(await lastStarted(zumra)).toMatchObject({ slow: false, pool: "resume" });
    await measured(yigit, zumra);
    await pauseBoth(yigit, zumra);
    const before = (await v2Of(zumra)).aligns;

    await seekBuffer(yigit, 900);
    const from = (await fake(yigit)).time;
    await seekThenPlay(yigit, zumra, 0);
    const y = await lastStarted(yigit);
    const z = await lastStarted(zumra);
    expect(y).toMatchObject({ by: "own", kind: "afterSeek", sender: null });
    // Zümra's phone would have planned a resume; it made Yiğit's start, with that latency, and no seek
    expect(z).toMatchObject({ by: "remote", kind: "afterSeek", seekTo: null, lead: y.lead, sender: { kind: "afterSeek", lead: y.lead * 1000 } });
    // Play came before Yiğit's page had seen the new position: the room still starts from there
    expect((await sharedOf(yigit)).pos).toBeCloseTo(from + 10, 1);

    // Yiğit's video starts about 900 ms after Zümra's: Zümra's page hears when, and moves once
    const held = await measured(yigit, zumra);
    expect(held.start!.began).not.toBe(held.at);
    await expect.poll(async () => (await v2Of(zumra)).aligns).toBe(before + 1);
    await yigit.waitForTimeout(1500);
    expect(Math.abs(await ahead(yigit, zumra))).toBeLessThan(TOGETHER);
    const line = zumra.getByTestId("debug-v2-together");
    await expect(line).toHaveAttribute("data-sender", "afterSeek");
    await expect(line).toHaveAttribute("data-sender-lead", String(Math.round(y.lead * 1000)));
    await expect(line).toHaveAttribute("data-aligned", "1");
    expect(Number(await line.getAttribute("data-off"))).toBeGreaterThan(300);
    await expect(line).toHaveAttribute("data-agreed", "");
    await expect(line).toContainText("bir kez hizalandı");
    const own = yigit.getByTestId("debug-v2-together");
    await expect(own).toHaveAttribute("data-sender", "");
    await expect(own).toHaveAttribute("data-late", /^-?\d+$/);
    await expect(own).toHaveAttribute("data-agreed", "1");
    await expect(own).toContainText("karşı telefon da buna göre");
    for (const x of [line, own]) {
      await expect(x).toHaveAttribute("data-current", "1");
      await expect(x).not.toContainText("önceki başlatma");
    }
    expect(Math.abs(await roomsApart(yigit, zumra))).toBeLessThan(50);
    // what Zümra's player was told: just playVideo, then that one seek; nothing was taken for a scrub
    const received = rows(zumra, { dir: "in", kind: "play", origin: "broadcast" }).first();
    await expect.poll(async () => (await stepsOf(received)).slice(0, 4)).toEqual(["playVideo", "BUFFERING", "PLAYING", "seekTo"]);
    for (const page of [yigit, zumra]) await expect(rows(page, { dir: "out", kind: "seek", origin: "youtube" })).toHaveCount(0);

    // paused again: the line still tells of that start, and says that it is over
    await pauseBoth(yigit, zumra);
    for (const x of [line, own]) {
      await expect(x).toHaveAttribute("data-current", "0");
      await expect(x).toContainText("(önceki başlatma)");
    }
  });

  test("only the receiver has learned slow starts after a seek: no needless seek, both start alike", async ({ context }) => {
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: V2 });
    await playAndPause(yigit, zumra);
    await seekBuffer(zumra, 1500);
    await seekThenPlay(yigit, zumra, 400);
    expect(await lastStarted(yigit)).toMatchObject({ slow: false, pool: "resume" });
    expect(await lastStarted(zumra)).toMatchObject({ slow: true, pool: "afterSeek" });
    await measured(yigit, zumra);
    await pauseBoth(yigit, zumra);
    const before = (await v2Of(zumra)).aligns;

    await seekBuffer(zumra, 0);
    await seekThenPlay(yigit, zumra, 0);
    const y = await lastStarted(yigit);
    const z = await lastStarted(zumra);
    expect(y).toMatchObject({ by: "own", kind: "resume" });
    // inside the window Zümra's phone has learned: alone it would have planned the slow start and seeked ahead
    expect(z.seek!.sinceMs).toBeLessThan(z.windowMs);
    expect(z).toMatchObject({ by: "remote", kind: "resume", seekTo: null, sender: { kind: "resume", lead: y.lead * 1000 } });
    await measured(yigit, zumra);
    await expect.poll(async () => (await v2Of(zumra)).starts.at(-1)!.aligned).toBe(false);
    expect((await v2Of(zumra)).aligns).toBe(before);
    expect(Math.abs(await ahead(yigit, zumra))).toBeLessThan(TOGETHER);
    const received = rows(zumra, { dir: "in", kind: "play", origin: "broadcast" }).first();
    expect(await stepsOf(received)).toEqual(["playVideo", "BUFFERING", "PLAYING"]);
  });

  test("the note never reaches the database; a phone that reloads gets the measured start from the other one", async ({ context }) => {
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: V2 });
    await playAndPause(yigit, zumra);
    await yigit.getByTestId("toggle-play").click();
    const held = await measured(yigit, zumra);
    const row = await yigit.evaluate(() => JSON.parse(localStorage.getItem("zy-test-state")!) as Record<string, unknown>);
    expect(row).toMatchObject({ eventId: held.eventId, playing: true });
    expect("start" in row).toBe(false);
    // saved once, when it was pressed; neither the measured start nor the other phone's answer was handed to the database
    const saves = (page: Page) =>
      page.evaluate((id) => {
        const all = (window as unknown as { __zySaved?: Held[] }).__zySaved ?? [];
        return all.filter((s) => s.eventId === id).map((s) => s.start?.began ?? null);
      }, held.eventId);
    expect(await saves(yigit)).toEqual([null]);
    expect(await saves(zumra)).toEqual([]);

    for (const [back, other] of [
      [zumra, yigit],
      [yigit, zumra], // the phone whose play it is, too
    ] as const) {
      await back.reload();
      await expect.poll(async () => (await fake(back)).state).toBe(1);
      await expect.poll(async () => (await sharedOf(back)).start?.began ?? null).toBe(held.start!.began!);
      expect((await sharedOf(back)).eventId).toBe(held.eventId);
      await back.waitForTimeout(2500);
      expect(Math.abs(await ahead(other, back))).toBeLessThan(TOGETHER);
    }
  });

  test("a play on YouTube's own controls: the other phone starts by what it has learned, then joins the measured start", async ({ context }) => {
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: V2 });
    await playAndPause(yigit, zumra);
    await yigit.waitForTimeout(1000); // past the quiet time after the app's pause
    await yigit.evaluate(() => window.__zyFake!.userPlay());
    await expect.poll(async () => (await fake(zumra)).state).toBe(1);
    // Yiğit's player was playing before the room knew: there is no planned start to tell of
    const z = await lastStarted(zumra);
    expect(z).toMatchObject({ by: "remote", sender: { kind: null, lead: 0, learned: false } });
    await expect.poll(async () => (await sharedOf(zumra)).start?.began ?? null).not.toBeNull();
    expect((await sharedOf(yigit)).start!.began).toBe((await sharedOf(zumra)).start!.began);
    await yigit.waitForTimeout(1500);
    expect(Math.abs(await roomsApart(yigit, zumra))).toBeLessThan(50);
    expect(Math.abs(await ahead(yigit, zumra))).toBeLessThan(TOGETHER);
    const line = zumra.getByTestId("debug-v2-together");
    await expect(line).toHaveAttribute("data-sender", "playing");
    await expect(line).toContainText("zaten oynuyordu");
  });

  test("a page in the background and back, on either phone: its player joins the common start again", async ({ context }) => {
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: V2 });
    await playAndPause(yigit, zumra);
    // Yiğit's start is about 700 ms late, so the common timeline is not the plan
    await seekBuffer(yigit, 700);
    await seekThenPlay(yigit, zumra, 0);
    const held = await measured(yigit, zumra);
    expect(held.start!.began! - held.at).toBeGreaterThan(300);
    for (const [away, other] of [
      [zumra, yigit],
      [yigit, zumra], // the phone whose play it is, too
    ] as const) {
      // what iOS does: the page is hidden, and its video paused
      const show = (state: "hidden" | "visible") =>
        away.evaluate((v) => {
          Object.defineProperty(document, "visibilityState", { configurable: true, get: () => v });
          if (v === "hidden") window.__zyFake!.userPause();
          document.dispatchEvent(new Event("visibilitychange"));
        }, state);
      await show("hidden");
      await away.waitForTimeout(1500);
      expect((await fake(away)).state).toBe(2);
      expect((await fake(other)).state).toBe(1); // that pause is nobody's
      await show("visible");
      await expect.poll(async () => (await fake(away)).state).toBe(1);
      await away.waitForTimeout(2500);
      expect((await sharedOf(away)).eventId).toBe(held.eventId);
      expect(Math.abs(await roomsApart(yigit, zumra))).toBeLessThan(50);
      expect(Math.abs(await ahead(other, away))).toBeLessThan(TOGETHER);
    }
  });

  test("v2 with the default start: no note counts on either side, and both panels say the modes differ", async ({ context }) => {
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: "?debug=1" });
    await playAndPause(yigit, zumra);
    // Yiğit's play carries the note; the default start on Zümra's phone does what it always did (P4: seek ahead, then play)
    await yigit.getByTestId("toggle-play").click();
    await expect.poll(async () => (await fake(zumra)).state).toBe(1);
    const received = rows(zumra, { dir: "in", kind: "play", origin: "broadcast" }).first();
    await expect.poll(async () => (await stepsOf(received)).slice(0, 2)).toEqual(["seekTo", "playVideo"]);
    await pauseBoth(yigit, zumra);
    // Zümra's play carries none: Yiğit's phone decides alone and says so
    await zumra.getByTestId("toggle-play").click();
    await expect.poll(async () => (await fake(yigit)).state).toBe(1);
    expect(await lastStarted(yigit)).toMatchObject({ by: "remote", sender: null, late: null, off: null, aligned: null });
    expect((await sharedOf(yigit)).start).toBeUndefined();
    await expect(yigit.getByTestId("debug-v2-together")).toContainText("başlatma bilgisi yok");
    await expect(yigit.getByTestId("debug-sync-mismatch")).toHaveAttribute("data-reasons", "mode", { timeout: 8000 });
    await expect(zumra.getByTestId("debug-partner-v2")).toBeVisible({ timeout: 8000 });
  });

  test("a slow channel, 450 ms each way, and different histories: the late play is sent ahead once, then both are together", async ({ context }) => {
    const { yigit, zumra } = await wiredPair(context, { yigit: { delay: 450 }, zumra: { delay: 450 } });
    await playAndPause(yigit, zumra);
    await yigit.waitForTimeout(500); // the pause is there too
    await seekBuffer(yigit, 1500);
    await seekThenPlay(yigit, zumra, 400);
    expect(await lastStarted(yigit)).toMatchObject({ slow: true, pool: "afterSeek" });
    await measured(yigit, zumra);
    await pauseBoth(yigit, zumra);
    await yigit.waitForTimeout(500);

    await seekBuffer(yigit, 900);
    await seekThenPlay(yigit, zumra, 0);
    const y = await lastStarted(yigit);
    const z = await lastStarted(zumra);
    // 450 ms on the way: Zümra's phone would have started that far behind, so its player was sent ahead first
    expect(z).toMatchObject({ by: "remote", kind: "resumeSeek", sender: { kind: "afterSeek", lead: y.lead * 1000, learned: true } });
    expect(z.seekTo).not.toBeNull();
    await measured(yigit, zumra);
    await yigit.waitForTimeout(2000);
    expect(Math.abs(await roomsApart(yigit, zumra))).toBeLessThan(50);
    expect(Math.abs(await ahead(yigit, zumra))).toBeLessThan(TOGETHER);
    for (const page of [yigit, zumra]) {
      expect((await v2Of(page)).aligns).toBeLessThanOrEqual(2);
      await expect(rows(page, { dir: "out", kind: "seek", origin: "youtube" })).toHaveCount(0);
    }
  });

  test("the revision before on the other phone: no note either way, both stay on the plan, and the panels say why", async ({ context }) => {
    // Yiğit's page hears what such a phone sends, Zümra's what such a phone would understand of v4
    const { yigit, zumra } = await wiredPair(context, { yigit: { revision: 4 }, zumra: { revision: 3 } });
    await playAndPause(yigit, zumra);
    await yigit.getByTestId("toggle-play").click();
    await expect.poll(async () => (await sharedOf(yigit)).start?.began ?? null).not.toBeNull(); // measured, and told
    expect((await sharedOf(zumra)).eventId).toBe((await sharedOf(yigit)).eventId);
    expect((await sharedOf(zumra)).start).toBeUndefined();
    expect(await lastStarted(zumra)).toMatchObject({ by: "remote", sender: null, off: null, aligned: null });
    await yigit.waitForTimeout(500);
    expect(await lastStarted(yigit)).toMatchObject({ by: "own", agreed: false });
    // Yiğit's phone keeps to the plan, which is all the other one knows
    expect(Math.abs(await roomsApart(yigit, zumra))).toBeLessThan(50);
    expect(Math.abs(await ahead(yigit, zumra))).toBeLessThan(TOGETHER);
    await expect(yigit.getByTestId("debug-v2-together")).toHaveAttribute("data-agreed", "0");
    await expect(yigit.getByTestId("debug-v2-together")).toContainText("karşı telefonun onayı yok");
    await expect(zumra.getByTestId("debug-v2-together")).toContainText("başlatma bilgisi yok");
    await expect(yigit.getByTestId("debug-sync-mismatch")).toHaveAttribute("data-reasons", "version", { timeout: 8000 });
    await expect(yigit.getByTestId("debug-sync-mismatch")).toContainText("bu: 4, karşı: 3");
  });

  test("the measured start is lost: both stay on the plan; after a reconnect both go by it and are together", async ({ context }) => {
    const { yigit, zumra } = await wiredPair(context, { yigit: { loseAgain: true }, zumra: {} });
    await playAndPause(yigit, zumra);
    // Yiğit's start is about 900 ms late, and that phone does not know it yet
    await seekBuffer(yigit, 900);
    await seekThenPlay(yigit, zumra, 0);
    await expect.poll(async () => (await sharedOf(yigit)).start?.began ?? null).not.toBeNull();
    await yigit.waitForTimeout(1000);
    expect((await sharedOf(zumra)).start!.began).toBeUndefined();
    expect(await lastStarted(yigit)).toMatchObject({ agreed: false });
    expect(Math.abs(await roomsApart(yigit, zumra))).toBeLessThan(50);
    const aligns = (await v2Of(zumra)).aligns;

    // the channel is fine again, and Zümra's connection drops and comes back
    await yigit.evaluate(() => ((window as unknown as { __loseAgain: boolean }).__loseAgain = false));
    await zumra.evaluate(() => {
      Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false });
      window.dispatchEvent(new Event("offline"));
    });
    await expect(zumra.getByTestId("connection-banner")).toBeVisible();
    await zumra.evaluate(() => {
      Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true });
      window.dispatchEvent(new Event("online"));
    });
    await measured(yigit, zumra);
    await expect.poll(async () => (await v2Of(zumra)).starts.at(-1)!.aligned).toBe(true);
    expect((await v2Of(zumra)).aligns).toBe(aligns + 1);
    await yigit.waitForTimeout(1500);
    expect(Math.abs(await roomsApart(yigit, zumra))).toBeLessThan(50);
    expect(Math.abs(await ahead(yigit, zumra))).toBeLessThan(TOGETHER);
  });
});

/** R6: from here on the first load of a cued video takes `ms`, with the states YouTube's real player reports; `refused`: how a blocked one ends */
const firstLoad = (page: Page, ms: number, refused?: "event" | "stuck") =>
  page.evaluate(([x, how]) => window.__zyFake!.setFirstLoad(x, how), [ms, refused] as const);

/** a video nobody has played yet, on both phones; its first load takes `ms` */
async function openFresh(yigit: Page, zumra: Page, ms: number, from = "") {
  await openVideo(yigit, `https://youtu.be/${VIDEO}${from}`);
  for (const page of [yigit, zumra]) {
    await expect.poll(async () => (await fake(page)).videoId).toBe(VIDEO);
    await firstLoad(page, ms);
    // was the user ever asked to tap?
    await page.evaluate(() => {
      const w = window as unknown as { __asked: boolean };
      w.__asked = false;
      setInterval(() => (w.__asked ||= !!document.querySelector('[data-testid="join-banner"]')), 20);
    });
  }
  await yigit.waitForTimeout(600);
}
const asked = (page: Page) => page.evaluate(() => (window as unknown as { __asked: boolean }).__asked);

/** [command, reason] of every command a row lists */
const reasonsOf = (row: Locator) =>
  row
    .locator("[data-step]")
    .evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset).filter((d) => d.why).map((d) => [d.step!, d.why!]));

interface Log {
  v2: {
    autoplay: { blockedEvents: number; verdict: string; note: string };
    starts: { kind: string; from: { state: string; t: number }; seekTo: number | null; blockedMs: number | null; end: string | null }[];
    log: { ms: number; what: string; why?: string; t: number | null }[];
    /** what starts from the end of the video have taught */
    replay: { leadMs: number; samples: number; held: number };
  };
}
async function copied(page: Page): Promise<Log> {
  await page.getByRole("button", { name: "Kopyala (JSON)" }).click();
  await expect(page.getByTestId("debug-copy-status")).toHaveText("Kopyalandı");
  return JSON.parse(await page.evaluate(() => navigator.clipboard.readText())) as Log;
}

test.describe("?debug=1&sync=v2: the first start (R6-R8)", () => {
  for (const [ms, corrections, pool] of [
    [2000, 0, "cold"],
    // more than the drift limit later than planned: moved on once, as the picture comes; 2.5 s and more is never learned
    [3200, 1, null],
  ] as const)
    test(`a video at its beginning whose first load takes ${ms} ms: playVideo once on each phone, from 0:00, and no needless question`, async ({
      context,
    }) => {
      const { yigit, zumra } = await pair(context, { yigit: V2, zumra: V2 });
      await openFresh(yigit, zumra, ms);
      await yigit.getByTestId("toggle-play").click();
      const sent = rows(yigit, { dir: "out", kind: "play", origin: "app" }).first();
      const received = rows(zumra, { dir: "in", kind: "play", origin: "broadcast" }).first();
      for (const [page, row, by] of [
        [yigit, sent, "own"],
        [zumra, received, "room"],
      ] as const) {
        const s = await lastStarted(page);
        expect(s).toMatchObject({ kind: "cold", st: 5, t: 0, seekTo: null, blocked: null, pool });
        expect(s.ms!).toBeGreaterThan(ms - 50);
        expect(s.ms!).toBeLessThan(ms + 400);
        expect((await stepsOf(row)).slice(0, 4)).toEqual(["playVideo", "UNSTARTED", "BUFFERING", "PLAYING"]);
        expect((await reasonsOf(row))[0]).toEqual(["playVideo", `${by}:start`]);
        const at = Number(await row.locator('[data-step="PLAYING"]').first().getAttribute("data-cur"));
        expect(at).toBeLessThan(0.1); // nothing of the beginning was skipped
        await expect(page.getByTestId("debug-v2-last")).toContainText("video zaten en başında");
        // the panel names the reason next to the command
        await expect(row.locator('[data-step="playVideo"]').first()).toContainText(`neden: ${by === "own" ? "bu telefonun düğmesi" : "gelen oda durumu"}, başlatma`);
        await expect(page.locator("[data-held]")).toHaveAttribute("data-held", "0");
      }
      await yigit.waitForTimeout(3500);
      for (const page of [yigit, zumra]) {
        expect(await asked(page)).toBe(false);
        expect(await engineOf(page)).toMatchObject({ v2: { samples: { cold: pool ? 1 : 0 } } });
      }
      expect(Math.abs(await ahead(yigit, zumra))).toBeLessThan(TOGETHER);
      for (const [row, by] of [
        [sent, "own"],
        [received, "room"],
      ] as const)
        expect(await reasonsOf(row)).toEqual([["playVideo", `${by}:start`], ...Array(corrections).fill(["seekTo", "player:drift"])]);
    });

  test("a video opened at 0:30: the first start is still placed there on both phones", async ({ context }) => {
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: V2 });
    await openFresh(yigit, zumra, 900, "?t=30");
    await yigit.getByTestId("toggle-play").click();
    for (const [page, row, by] of [
      [yigit, rows(yigit, { dir: "out", kind: "play", origin: "app" }).first(), "own"],
      [zumra, rows(zumra, { dir: "in", kind: "play", origin: "broadcast" }).first(), "room"],
    ] as const) {
      const s = await lastStarted(page);
      expect(s).toMatchObject({ kind: "cold", st: 5, t: 30 });
      expect(s.seekTo!).toBeGreaterThanOrEqual(30);
      expect(s.seekTo!).toBeLessThan(30.6);
      expect((await reasonsOf(row)).slice(0, 2)).toEqual([
        ["seekTo", `${by}:place`],
        ["playVideo", `${by}:start`],
      ]);
      const at = Number(await row.locator('[data-step="PLAYING"]').first().getAttribute("data-cur"));
      expect(at).toBeGreaterThanOrEqual(30);
      expect(at).toBeLessThan(30.7);
    }
  });

  test("the browser refuses the other phone's first start: YouTube's onAutoplayBlocked is recorded, the question comes as before, one tap joins", async ({
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: `${V2}&autoplay=blocked` });
    await openFresh(yigit, zumra, 700);
    const line = zumra.getByTestId("debug-v2-autoplay");
    await expect(line).toHaveAttribute("data-blocks", "0");
    await expect(line).toContainText("bildirilmedi; bu, engellenmediğini kanıtlamaz");
    await yigit.getByTestId("toggle-play").click();
    await expect(line).toHaveAttribute("data-blocks", /^[1-9]/); // the second try, 1.5 s later, is refused too
    expect(Number(await line.getAttribute("data-blocked-ms"))).toBeGreaterThan(250);
    expect(Number(await line.getAttribute("data-blocked-ms"))).toBeLessThan(700);
    await expect(line).toContainText(/[1-9]\d* kez bildirildi, son başlatmada playVideo'dan \d+ ms sonra/);
    // what the engine does is what it did: it tries again, then asks
    await expect(zumra.getByTestId("join-banner")).toBeVisible();
    expect((await fake(zumra)).state).not.toBe(1);
    await zumra.getByTestId("join-banner").getByRole("button").click();
    await expect.poll(async () => (await fake(zumra)).state).toBe(1);
    await expect(zumra.getByTestId("join-banner")).toHaveCount(0);
    await zumra.waitForTimeout(2500);
    expect(Math.abs(await ahead(yigit, zumra))).toBeLessThan(1000); // the drift limit, as after any tap

    // the page goes and comes back: that is in the log too
    await zumra.evaluate(() => {
      for (const v of ["hidden", "visible"]) {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => v });
        document.dispatchEvent(new Event("visibilitychange"));
      }
    });
    const { v2 } = await copied(zumra);
    expect(v2.autoplay.verdict).toBe("blocked");
    expect(v2.autoplay.blockedEvents).toBeGreaterThanOrEqual(1);
    expect(v2.starts[0]).toMatchObject({ kind: "cold", from: { state: "CUED", t: 0 }, seekTo: null, blockedMs: expect.any(Number) });
    const what = v2.log.map((x) => x.what);
    expect(what.slice(0, 2)).toEqual(["playVideo", "onAutoplayBlocked"]);
    expect(what.slice(-2)).toEqual(["PAGE_HIDDEN", "PAGE_VISIBLE"]);
    for (const x of v2.log) expect(x.why !== undefined, x.what).toBe(/^(seekTo|(play|pause)Video|(cue|load)VideoById)$/.test(x.what));
    expect(v2.log.map((x) => x.why).filter(Boolean)).toEqual(expect.arrayContaining(["room:start", "tick:retry", "tap:place", "tap:start"]));
    // both on the phone's own clock, in order
    expect(v2.log.map((x) => x.ms)).toEqual(v2.log.map((x) => x.ms).sort((a, b) => a - b));
    // the room pauses: the line still tells of that start, and says that it is over
    await pauseBoth(yigit, zumra);
    await expect(line).toContainText("önceki başlatmada playVideo'dan");
    // a new measurement starts empty: what was refused before it is not in it
    await zumra.getByRole("button", { name: "Temizle" }).click();
    await expect(line).toHaveAttribute("data-blocks", "0");
    expect((await copied(zumra)).v2).toMatchObject({ autoplay: { blockedEvents: 0, verdict: "unknown" }, log: [] });
    // Yiğit's browser refused nothing, or did not say so: the copy never claims that autoplay is allowed
    const own = await copied(yigit);
    expect(own.v2.autoplay).toMatchObject({ blockedEvents: 0, verdict: "unknown", note: expect.stringContaining("kanıtlamaz") });
  });

  test("a refused first start that says nothing and stays BUFFERING: the question comes after five seconds, one tap joins", async ({ context }) => {
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: `${V2}&autoplay=blocked` });
    await openFresh(yigit, zumra, 700);
    await firstLoad(zumra, 700, "stuck");
    await yigit.getByTestId("toggle-play").click();
    await expect.poll(async () => (await fake(yigit)).state).toBe(1);
    await zumra.waitForTimeout(3000);
    expect(await asked(zumra)).toBe(false); // it looks just like a slow load
    await expect(zumra.getByTestId("join-banner")).toBeVisible({ timeout: 4000 });
    await expect(zumra.getByTestId("debug-v2-autoplay")).toHaveAttribute("data-blocks", "0");
    await zumra.getByTestId("join-banner").getByRole("button").click();
    await expect.poll(async () => (await fake(zumra)).state).toBe(1);
    await expect(zumra.getByTestId("join-banner")).toHaveCount(0);
  });

  test("one extremely slow resume (R7) is kept and shown, but does not plan the next plays; from the third resume on all of them count", async ({
    context,
  }) => {
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: V2 });
    await playAndPause(yigit, zumra);
    const line = yigit.getByTestId("debug-v2-leads");
    /** Yiğit's Play after a pause; what it planned with (ms) */
    const resume = async (nth: number) => {
      await yigit.getByTestId("toggle-play").click();
      await expect.poll(async () => (await v2Of(yigit)).samples.resume, { timeout: 8000 }).toBe(nth);
      const s = await lastStarted(yigit);
      expect(s).toMatchObject({ by: "own", kind: "resume", seekTo: null, seek: null });
      const row = rows(yigit, { dir: "out", kind: "play", origin: "app" }).first();
      await expect(yigit.getByTestId("debug-v2-start")).toContainText("bu telefon · seek'siz devam · kendi seek'i yok · öncesinde kullanıcı seek'i yok");
      expect((await stepsOf(row)).slice(0, 3)).toEqual(["playVideo", "BUFFERING", "PLAYING"]);
      return s;
    };
    // as slow as the one measured on the iPhone among normal ones (1892 ms)
    await yigit.evaluate(() => window.__zyFake!.setStall(1772));
    const slow = await resume(1);
    expect(slow.ms!).toBeGreaterThan(1850);
    expect(slow.lead).toBe(0.25);
    await expect(line).toHaveAttribute("data-held", "1");
    await expect(line).toContainText("1, 1 aşırı yavaş: henüz sayılmıyor");
    expect((await v2Of(yigit)).leads.resume).toBe(0.25);
    await yigit.waitForTimeout(1500);
    await pauseBoth(yigit, zumra);
    // planned as if it had never been; this one counts at once
    const next = await resume(2);
    expect(next.lead).toBe(0.25);
    expect(next.ms!).toBeLessThan(600);
    await expect(line).toHaveAttribute("data-held", "1");
    expect((await v2Of(yigit)).leads.resume * 1000).toBeCloseTo(next.ms!, 0);
    await yigit.waitForTimeout(500);
    await pauseBoth(yigit, zumra);
    // three: the median leaves the slow one out by itself
    const third = await resume(3);
    expect(third.lead * 1000).toBeCloseTo(next.ms!, 0);
    await expect(line).toHaveAttribute("data-held", "0");
    await expect(line).not.toContainText("aşırı yavaş");
    expect((await v2Of(yigit)).leads.resume * 1000).toBeCloseTo(Math.max(next.ms!, third.ms!), 0);
  });

  test("the default start of the same slow video is what it was: placed, tried again and asked, with nothing of R6-R8 in the panel", async ({
    context,
  }) => {
    const { yigit, zumra } = await pair(context, { yigit: "?debug=1", zumra: "?debug=1" });
    await openFresh(yigit, zumra, 3200);
    await yigit.getByTestId("toggle-play").click();
    await expect.poll(async () => (await fake(yigit)).state).toBe(1);
    const sent = rows(yigit, { dir: "out", kind: "play", origin: "app" }).first();
    // P4: the seek to 0:00, then the load looks like a refused start
    expect((await stepsOf(sent)).slice(0, 7)).toEqual(["seekTo", "UNSTARTED", "BUFFERING", "UNSTARTED", "playVideo", "seekTo", "UNSTARTED"]);
    expect(await reasonsOf(sent)).toEqual([]);
    expect(await asked(yigit)).toBe(true);
    await expect(yigit.getByTestId("debug-v2-autoplay")).toHaveCount(0);
    await expect(yigit.getByTestId("debug-panel")).not.toContainText("neden:");
    // YouTube is not even asked for the event
    for (const page of [yigit, zumra])
      expect(
        await page.evaluate(() => Object.keys((window as unknown as { __zyFake: { player: { events: object } } }).__zyFake.player.events)),
      ).toEqual(["onReady", "onStateChange", "onError"]);
  });
});

/** what the panel copies of a start's measurement */
interface Measured {
  kind: string;
  leadMs: number;
  playingMs: number | null;
  retriesMs: number[];
  blockedMs: number | null;
  pool: string | null;
  notLearned: string | null;
  /** only of a start from the end of the video */
  settledMs?: number | null;
  end: string | null;
  progress: { atMs: number; loadedFraction: number | null; tickDelayMs: number | null }[];
}
const startsOf = async (page: Page) => (await copied(page)).v2.starts as unknown as Measured[];

/** as an iPhone does: the page is hidden (or back), and the player hears of it itself */
const showPage = (page: Page, state: "hidden" | "visible") =>
  page.evaluate((v) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => v });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);

test.describe("?debug=1&sync=v2: what is measured of a start, and what teaches nothing", () => {
  test.beforeEach(({ context }) => context.grantPermissions(["clipboard-read", "clipboard-write"]));

  test("a first load of 2 s further on in the video is tried again as before; its whole time and the further try are in the copy, and it teaches nothing", async ({
    context,
  }) => {
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: V2 });
    await openFresh(yigit, zumra, 2000, "?t=30");
    await yigit.getByTestId("toggle-play").click();
    for (const page of [yigit, zumra]) await expect.poll(async () => (await fake(page)).state).toBe(1);
    for (const [page, row, by] of [
      [yigit, rows(yigit, { dir: "out", kind: "play", origin: "app" }).first(), "own"],
      [zumra, rows(zumra, { dir: "in", kind: "play", origin: "broadcast" }).first(), "room"],
    ] as const) {
      expect((await reasonsOf(row)).slice(0, 3)).toEqual([
        ["seekTo", `${by}:place`],
        ["playVideo", `${by}:start`],
        ["playVideo", "tick:retry"],
      ]);
      const s = (await startsOf(page))[0];
      expect(s).toMatchObject({ kind: "cold", pool: null, notLearned: "retry", end: "retry" });
      expect(s.playingMs!).toBeGreaterThan(1950);
      expect(s.playingMs!).toBeLessThan(2400);
      // the first check after the quiet time of 1.2 s
      expect(s.retriesMs).toHaveLength(1);
      expect(s.retriesMs[0]).toBeGreaterThanOrEqual(1190);
      expect(s.retriesMs[0]).toBeLessThan(1700);
      // read from playVideo to PLAYING, past that further try
      expect(s.progress[0]).toEqual({ atMs: 0, loadedFraction: 0, tickDelayMs: null });
      expect(s.progress.at(-1)).toEqual({ atMs: s.playingMs, loadedFraction: expect.any(Number), tickDelayMs: null });
      expect(s.progress.at(-1)!.loadedFraction!).toBeGreaterThan(0);
      expect(s.progress.filter((x) => x.atMs > s.retriesMs[0] + 1 && x.atMs < s.playingMs!).length).toBeGreaterThan(0);
      expect(await v2Of(page)).toMatchObject({ samples: { cold: 0 }, leads: { cold: 1.3 } });
      await expect(page.getByTestId("debug-v2-start")).toContainText("öğretmedi: yeniden deneme önce geldi");
    }
  });

  test("a start cut short and given again plays at once: that is written down and plans nothing; the next video's first start teaches", async ({ context }) => {
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: V2 });
    await openFresh(yigit, zumra, 1500);
    await yigit.evaluate(() => window.__zyFake!.setAgain(80));
    // Play, and Pause before the picture: YouTube's player goes on loading
    await yigit.getByTestId("toggle-play").click();
    await yigit.waitForTimeout(500);
    await yigit.getByTestId("toggle-play").click();
    await yigit.waitForTimeout(1500);
    expect((await fake(yigit)).state).toBe(-1);
    await yigit.getByTestId("toggle-play").click();
    await expect.poll(async () => (await fake(yigit)).state).toBe(1);
    const [cut, again] = await startsOf(yigit);
    expect(cut).toMatchObject({ kind: "cold", playingMs: null, retriesMs: [], pool: null, notLearned: null, end: "own" });
    expect(again).toMatchObject({ kind: "cold", retriesMs: [], pool: null, notLearned: "earlierLoad", end: "playing" });
    expect(again.playingMs!).toBeLessThan(400);
    expect(await v2Of(yigit)).toMatchObject({ samples: { cold: 0 }, leads: { cold: 1.3 } });
    await expect(yigit.getByTestId("debug-v2-start")).toContainText("öğretmedi: videonun yüklenmesi daha önce başlamıştı");

    await yigit.getByRole("button", { name: "Video değiştir" }).click();
    await openVideo(yigit, "https://youtu.be/9bZkp7q19f0");
    for (const page of [yigit, zumra]) await expect.poll(async () => (await fake(page)).videoId).toBe("9bZkp7q19f0");
    await yigit.waitForTimeout(1500);
    await yigit.getByTestId("toggle-play").click();
    await expect.poll(async () => (await fake(yigit)).state).toBe(1);
    const next = (await startsOf(yigit)).at(-1)!;
    expect(next).toMatchObject({ kind: "cold", leadMs: 1300, retriesMs: [], pool: "cold", notLearned: null, end: "playing" });
    expect(next.playingMs!).toBeGreaterThan(1450);
    expect(next.progress[0].loadedFraction).toBe(0); // nothing of this video is loaded yet
    expect((await v2Of(yigit)).samples.cold).toBe(1);
  });

  test("the page hidden under a first load, and back: the start after the return plays at once and plans nothing", async ({ context }) => {
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: V2 });
    await openFresh(yigit, zumra, 1500);
    await yigit.evaluate(() => window.__zyFake!.setAgain(90));
    await yigit.getByTestId("toggle-play").click();
    await yigit.waitForTimeout(600);
    await showPage(yigit, "hidden");
    await yigit.waitForTimeout(1500);
    expect((await fake(yigit)).state).toBe(-1); // the load ended with the page
    await showPage(yigit, "visible");
    await expect.poll(async () => (await fake(yigit)).state).toBe(1);
    await yigit.waitForTimeout(500);
    const starts = await startsOf(yigit);
    // the first to act after the return is the page (a start of its own) or the engine's check (a further try), as it
    // happens: either way it played at once, and that is named, not learned
    const came = starts.filter((x) => x.playingMs !== null);
    expect(came).toHaveLength(1);
    expect(came[0].notLearned).toBe(came[0].retriesMs.length ? "hidden" : "earlierLoad");
    expect(came[0].playingMs! - (came[0].retriesMs.at(-1) ?? 0)).toBeLessThan(400);
    // it was read until the page was hidden, and not behind it
    const log = (await copied(yigit)).v2.log as { ms: number; what: string }[];
    const at = (what: string) => log.find((x) => x.what === what)!.ms - log.find((x) => x.what === "playVideo")!.ms;
    const [gone, back] = [at("PAGE_HIDDEN"), at("PAGE_VISIBLE")];
    expect(back - gone).toBeGreaterThan(1400);
    expect(starts[0].progress.some((x) => x.atMs > 0 && x.atMs <= gone)).toBe(true);
    expect(starts[0].progress.filter((x) => x.atMs > gone + 20 && x.atMs < back - 20)).toEqual([]);
    expect(await v2Of(yigit)).toMatchObject({ samples: { cold: 0 }, leads: { cold: 1.3 } });
  });

  for (const [place, from] of [
    ["at its beginning", ""],
    // the player's states look like a load that goes on: only YouTube's onAutoplayBlocked tells it apart
    ["at 0:30", "?t=30"],
  ] as const)
    test(`a video ${place}, the browser refuses the start, and the user taps YouTube's own button before the next try: the time of that tap plans nothing`, async ({
      context,
    }) => {
      const { yigit, zumra } = await pair(context, { yigit: V2, zumra: `${V2}&autoplay=blocked` });
      await openFresh(yigit, zumra, 700, from);
      await zumra.evaluate(() => {
        window.__zyFake!.setAgain(120); // YouTube's player loaded on meanwhile
        const { events } = (window as unknown as { __zyFake: { player: { events: { onAutoplayBlocked?(e: unknown): void } } } }).__zyFake.player;
        const told = events.onAutoplayBlocked!;
        let tapped = false;
        events.onAutoplayBlocked = (e) => {
          told(e);
          if (!tapped) setTimeout(() => document.querySelector<HTMLElement>('[data-testid="fake-player"]')!.click(), 250);
          tapped = true;
        };
      });
      await yigit.getByTestId("toggle-play").click();
      for (const page of [yigit, zumra]) await expect.poll(async () => (await fake(page)).state).toBe(1);
      const refused = (await startsOf(zumra))[0];
      expect(refused).toMatchObject({ kind: "cold", retriesMs: [], blockedMs: expect.any(Number), pool: null, notLearned: "refused", end: "playing" });
      expect(refused.blockedMs!).toBeGreaterThan(290);
      expect(refused.playingMs! - refused.blockedMs!).toBeGreaterThan(360); // the user's 250 ms are in it
      expect(refused.playingMs!).toBeLessThan(1190);
      expect(await v2Of(zumra)).toMatchObject({ samples: { cold: 0 }, leads: { cold: 1.3 } });
      await expect(zumra.getByTestId("debug-v2-start")).toContainText("öğretmedi: tarayıcı başlatmayı reddetmişti, süre kullanıcının dokunuşunu bekledi");
      // nothing was refused on the other phone: its first load teaches as ever
      expect((await startsOf(yigit))[0]).toMatchObject({ blockedMs: null, pool: "cold", notLearned: null });
      expect(await asked(zumra)).toBe(false);

      await zumra.getByRole("button", { name: "Video değiştir" }).click();
      await openVideo(zumra, "https://youtu.be/9bZkp7q19f0");
      for (const page of [yigit, zumra]) await expect.poll(async () => (await fake(page)).videoId).toBe("9bZkp7q19f0");
      await zumra.waitForTimeout(1500);
      await zumra.getByTestId("toggle-play").click();
      await expect.poll(async () => (await fake(zumra)).state).toBe(1);
      const next = (await startsOf(zumra)).at(-1)!;
      expect(next).toMatchObject({ kind: "cold", leadMs: 1300, retriesMs: [], blockedMs: null, pool: "cold", notLearned: null, end: "playing" });
      expect(next.playingMs!).toBeGreaterThan(650);
      expect((await v2Of(zumra)).samples.cold).toBe(1);
    });

  test("a video watched to its end and started again, twice: planned with what such starts take, nobody is moved, and the next video is planned with first loads", async ({
    context,
  }) => {
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: V2 });
    const both = [yigit, zumra];
    await openFresh(yigit, zumra, 1500);
    for (const page of both) await page.evaluate(() => window.__zyFake!.setReplay(200));
    const poolOf = async (page: Page) => (await copied(page)).v2.replay;
    /** the corrections since this phone's newest start */
    const moved = async (page: Page) => {
      const { log } = (await copied(page)).v2;
      return log.slice(log.findLastIndex((x) => x.why?.endsWith(":start"))).filter((x) => x.why?.endsWith(":drift"));
    };
    await yigit.getByTestId("toggle-play").click();
    for (const page of both) {
      expect((await lastStarted(page)).pool).toBe("cold");
      expect(await poolOf(page)).toEqual({ leadMs: 800, samples: 0, held: 0 });
    }
    for (let i = 0; i < 2; i++) {
      await yigit.waitForTimeout(1500);
      await yigit.evaluate(() => window.__zyFake!.userSeek(598.5));
      // the video of one phone ends first; the room pauses there, and the other's may stop just before its end
      await expect.poll(async () => (await fake(yigit)).state === 0 || (await fake(zumra)).state === 0).toBe(true);
      await yigit.waitForTimeout(1200);
      const at = (await fake(yigit)).state === 0 ? yigit : zumra;
      const before = await poolOf(at);
      if (before.samples === 0) expect(before.leadMs).toBe(800);
      await at.getByTestId("toggle-play").click();
      await expect.poll(async () => (await poolOf(at)).samples).toBe(before.samples + 1);
      const s = (await startsOf(at)).at(-1)!;
      expect(s).toMatchObject({ kind: "cold", from: { state: "ENDED" }, leadMs: before.leadMs, retriesMs: [], pool: "replay", notLearned: null, end: "playing" });
      expect(s.playingMs!).toBeLessThan(130); // YouTube says PLAYING at once
      expect(s.settledMs!).toBeGreaterThan(185); // it plays 200 ms after the call
      expect(s.settledMs!).toBeLessThan(400);
      await expect(at.getByTestId("debug-v2-start")).toContainText("bu telefon · sondan yeniden başlatma · seekTo(");
      await expect(at.getByTestId("debug-v2-start")).toContainText("havuz: sondan yeniden başlatma");
      await expect(at.getByTestId("debug-v2-leads")).toHaveAttribute("data-samples-replay", String(before.samples + 1));
      await yigit.waitForTimeout(1500);
      for (const page of both) {
        expect((await fake(page)).state).toBe(1);
        expect(await moved(page)).toEqual([]);
        expect((await v2Of(page)).samples.cold).toBe(1);
      }
    }
    expect(Math.abs(await ahead(yigit, zumra))).toBeLessThan(TOGETHER);

    const learned = (await v2Of(yigit)).leads.cold;
    expect(learned).toBeGreaterThan(1.45);
    await yigit.getByRole("button", { name: "Video değiştir" }).click();
    await openVideo(yigit, "https://youtu.be/9bZkp7q19f0");
    for (const page of both) await expect.poll(async () => (await fake(page)).videoId).toBe("9bZkp7q19f0");
    await yigit.waitForTimeout(1500);
    await yigit.getByTestId("toggle-play").click();
    for (const page of both) expect((await lastStarted(page)).pool).toBe("cold");
    expect((await startsOf(yigit)).at(-1)!.leadMs).toBeCloseTo(learned * 1000, 0);
    await yigit.waitForTimeout(1500);
    for (const page of both) expect(await moved(page)).toEqual([]);
  });

  test("another video, and Play at once, while YouTube still answers for the one that has ended: planned as a first load, and nothing is learned", async ({
    context,
  }) => {
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: V2 });
    const both = [yigit, zumra];
    await openFresh(yigit, zumra, 900);
    for (const page of both) await page.evaluate(() => window.__zyFake!.setReplay(200));
    const learnedOf = async (page: Page) => ({
      cold: (await v2Of(page)).samples.cold,
      replay: (await copied(page)).v2.replay.samples,
    });
    await yigit.getByTestId("toggle-play").click();
    for (const page of both) expect((await lastStarted(page)).pool).toBe("cold");
    /** the video of one phone ends first, and the room pauses there */
    const end = async () => {
      await yigit.waitForTimeout(1500);
      await yigit.evaluate(() => window.__zyFake!.userSeek(598.5));
      await expect.poll(async () => (await fake(yigit)).state === 0 || (await fake(zumra)).state === 0).toBe(true);
      await yigit.waitForTimeout(1200);
      return (await fake(yigit)).state === 0 ? yigit : zumra;
    };
    // that phone learns what a start from the end takes
    const first = await end();
    await first.getByTestId("toggle-play").click();
    await expect.poll(async () => (await learnedOf(first)).replay).toBe(1);
    const at = await end();
    const [before, plan] = [await learnedOf(at), (await v2Of(at)).leads.cold * 1000];
    expect(before.cold).toBe(1);
    expect(plan).toBeGreaterThan(850);

    await at.evaluate(() => window.__zyFake!.setStale(600)); // longer than measured: the click below comes in time on a busy computer too
    await at.getByRole("button", { name: "Video değiştir" }).click();
    await at.getByLabel("YouTube bağlantısı").fill("https://youtu.be/9bZkp7q19f0");
    await at.getByRole("button", { name: "Aç", exact: true }).evaluate((open: HTMLElement) => {
      open.click();
      const wait = setInterval(() => {
        if (window.__zyFake!.snapshot().videoId !== "9bZkp7q19f0") return;
        clearInterval(wait);
        setTimeout(() => document.querySelector<HTMLElement>('[data-testid="toggle-play"]')!.click(), 60);
      }, 5);
    });
    for (const page of both) await expect.poll(async () => (await fake(page)).videoId).toBe("9bZkp7q19f0");
    for (const page of both) await expect.poll(async () => (await fake(page)).state).toBe(1);
    const s = (await startsOf(at)).at(-1)!;
    expect(s).toMatchObject({ kind: "cold", from: { state: "ENDED" }, retriesMs: [], pool: null, notLearned: "oldVideo", end: "playing" });
    expect(s.leadMs).toBeCloseTo(plan, 0);
    expect(s.playingMs!).toBeLessThan(600); // of the video before: this one's first load takes 900 ms
    expect(Object.keys(s)).not.toContain("settledMs");
    await expect(at.getByTestId("debug-v2-start")).toContainText("bu telefon · soğuk başlangıç · seekTo(");
    await expect(at.getByTestId("debug-v2-start")).toContainText("öğretmedi: YouTube henüz önceki videonun sonundaydı");
    expect(await learnedOf(at)).toEqual(before);
  });

  test("how late the engine's checks run: a page kept busy for half a second shows it, with what was loaded at every check", async ({ context }) => {
    const { yigit, zumra } = await pair(context, { yigit: V2, zumra: V2 });
    await openFresh(yigit, zumra, 1800);
    await yigit.getByTestId("toggle-play").click();
    await yigit.waitForTimeout(300);
    await yigit.evaluate(() => {
      const end = performance.now() + 500;
      while (performance.now() < end);
    });
    await expect.poll(async () => (await fake(yigit)).state).toBe(1);
    const s = (await startsOf(yigit))[0];
    expect(s).toMatchObject({ kind: "cold", retriesMs: [], pool: "cold", notLearned: null, end: "playing" });
    const checks = s.progress.slice(1, -1);
    expect(checks.length).toBeGreaterThanOrEqual(3);
    // due within the first 250 ms of the busy half second, it ran after it
    expect(Math.max(...checks.map((x) => x.tickDelayMs ?? 0))).toBeGreaterThan(200);
    expect(Math.max(...checks.map((x) => x.tickDelayMs ?? 0))).toBeLessThan(900);
    for (const x of checks) {
      expect(x.tickDelayMs === null || x.tickDelayMs >= 0).toBe(true);
      expect(x.loadedFraction).toBe(0);
    }
    const at = s.progress.map((x) => x.atMs);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(at[0]).toBe(0);
    expect(at.at(-1)).toBe(s.playingMs);
    expect(s.progress.at(-1)!.loadedFraction!).toBeGreaterThan(0);
  });

  test("the default start, with the panel and without it, never asks YouTube what is loaded, and its copy has none of the fields; v2 does", async ({
    context,
  }) => {
    const count = (page: Page) =>
      page.evaluate(() => {
        const w = window as unknown as { __zyFake: { player: { getVideoLoadedFraction(): number } }; __asks: number };
        const p = w.__zyFake.player;
        const real = p.getVideoLoadedFraction.bind(p);
        w.__asks = 0;
        p.getVideoLoadedFraction = () => {
          w.__asks++;
          return real();
        };
      });
    const asks = (page: Page) => page.evaluate(() => (window as unknown as { __asks: number }).__asks);
    const { yigit, zumra } = await pair(context, { yigit: "?debug=1", zumra: "" });
    await openFresh(yigit, zumra, 1500, "?t=30");
    for (const page of [yigit, zumra]) await count(page);
    const play = async () => {
      await yigit.getByTestId("toggle-play").click();
      for (const page of [yigit, zumra]) await expect.poll(async () => (await fake(page)).state).toBe(1);
      await yigit.waitForTimeout(500);
    };
    await play();
    await showPage(yigit, "hidden");
    await yigit.waitForTimeout(500);
    await showPage(yigit, "visible");
    await yigit.waitForTimeout(500);
    await yigit.getByTestId("toggle-play").click();
    await yigit.waitForTimeout(500);
    await play();
    for (const page of [yigit, zumra]) expect(await asks(page)).toBe(0);
    await yigit.getByRole("button", { name: "Kopyala (JSON)" }).click();
    await expect(yigit.getByTestId("debug-copy-status")).toHaveText("Kopyalandı");
    const json = await yigit.evaluate(() => navigator.clipboard.readText());
    expect(JSON.parse(json)).not.toHaveProperty("v2");
    for (const f of ["retriesMs", "notLearned", "progress", "loadedFraction", "tickDelayMs"]) expect(json).not.toContain(f);
    await yigit.close();

    const again = await context.newPage();
    await login(again, "Yiğit", V2);
    await expect.poll(async () => (await fake(again)).videoId).toBe(VIDEO);
    await count(again);
    await again.getByTestId("toggle-play").click(); // the room's pause
    await again.waitForTimeout(500);
    await again.getByTestId("toggle-play").click();
    await expect.poll(async () => (await fake(again)).state).toBe(1);
    expect(await asks(again)).toBeGreaterThan(0);
  });
});
