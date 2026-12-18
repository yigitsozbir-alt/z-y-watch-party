import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";

/**
 * The ?debug=1 latency panel. Like watch-party.spec.ts, both phones share one
 * browser context, so the test build's BroadcastChannel bus connects them.
 */

const VIDEO = "dQw4w9WgXcQ";

type Who = "Yiğit" | "Zümra";

async function login(page: Page, who: Who, query = "") {
  await page.goto(`/${query}`);
  await page.getByRole("radio", { name: who }).click();
  await page.getByLabel("Erişim kodu").fill("1234");
  await page.getByRole("button", { name: "Odaya gir" }).click();
  // with ?debug=1 the chat column opens on the measurements, so wait for the room's controls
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
  page.locator(
    `[data-testid="debug-row"][data-dir="${sel.dir}"][data-kind="${sel.kind}"][data-origin="${sel.origin}"]`,
  );

/**
 * The engine has compared its player with the room's timeline at least once (it has a drift).
 * Until then a newly opened video is still "loading" for the engine (up to 2.5 s), and the
 * player's own events, a pause on YouTube's controls included, are ignored on purpose.
 */
const following = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { __zyEngine: { debugInfo(): { lastDrift: number | null } } }).__zyEngine.debugInfo().lastDrift !== null,
  );

/** P4 as the engine in the page runs it (test builds expose the engine as window.__zyEngine). */
const p4Of = (page: Page) =>
  page.evaluate(() => (window as unknown as { __zyEngine: { debugInfo(): { startComp: boolean } } }).__zyEngine.debugInfo().startComp);

/** The steps listed in a row (they are in the page even while the list is folded). */
const stepsOf = (row: Locator) =>
  row.locator("[data-step]").evaluateAll((els) =>
    els.map((e) => {
      const d = (e as HTMLElement).dataset;
      const num = (v: string | undefined) => (v === undefined || v === "" ? null : Number(v));
      return { what: d.step!, dt: Number(d.dt), t: num(d.t), cur: num(d.cur), room: num(d.room) };
    }),
  );

/** The distance between the videos as the panel shows it, null before the first steady measurement. */
async function offset(page: Page) {
  const el = page.getByTestId("debug-offset-value");
  if ((await el.count()) === 0) return null;
  const [median, samples, mode, bound] = await Promise.all(
    ["data-median", "data-samples", "data-mode", "data-bound"].map((a) => el.getAttribute(a)),
  );
  return { median: Number(median), samples: Number(samples), mode, bound: Number(bound) };
}

/**
 * Where a page's (fake) video is, independent of time: its position minus the machine's
 * wall clock. Both pages share that clock, so the difference of two readings is the real
 * distance between the videos while both play.
 */
const timeline = (page: Page) =>
  page.evaluate(() => {
    const s = window.__zyFake!.snapshot();
    return { state: s.state, base: s.time - Date.now() / 1000 };
  });

/** Zümra's video minus Yiğit's (ms), read on the machine's clock. */
async function realDistance(yigit: Page, zumra: Page) {
  const [y, z] = await Promise.all([timeline(yigit), timeline(zumra)]);
  expect([y.state, z.state]).toEqual([1, 1]);
  return (z.base - y.base) * 1000;
}

interface DebugJson {
  app: string;
  version: number;
  slot: string;
  tab: string;
  partnerTabs: string[];
  p4: boolean | null;
  engine: { startLeadMs: number; seekLeadMs: number; lastDriftMs: number | null; corrections: number } | null;
  rttMs: number[];
  offsets: Array<{ offset: number; steady: boolean; mode: string | null; tab: string | null; partner: { p4: boolean } }>;
  rows: Array<{
    eventId: string;
    dir: "out" | "in";
    kind: string;
    origin: string;
    net: number | null;
    engine: number | null;
    player: number | null;
    steps: Array<{ what: string; dt: number; srv: number; t: number | null; cur: number | null; room: number | null }>;
  }>;
}

async function copyJson(page: Page): Promise<{ text: string; json: DebugJson }> {
  await page.getByRole("button", { name: "Kopyala (JSON)" }).click();
  await expect(page.getByTestId("debug-copy-status")).toHaveText("Kopyalandı");
  const text = await page.evaluate(() => navigator.clipboard.readText());
  return { text, json: JSON.parse(text) as DebugJson };
}

/** play, pause and play again: the second play reaches a PAUSED (not cued) player */
async function playPausePlay(yigit: Page, zumra: Page) {
  await openVideo(yigit, `https://youtu.be/${VIDEO}?t=30`);
  await expect.poll(async () => (await fake(zumra)).videoId).toBe(VIDEO);
  await yigit.getByTestId("toggle-play").click();
  await expect.poll(async () => (await fake(zumra)).state).toBe(1);
  await yigit.getByTestId("toggle-play").click();
  await expect.poll(async () => (await fake(zumra)).state).toBe(2);
  await yigit.waitForTimeout(500);
  await yigit.getByTestId("toggle-play").click();
  await expect.poll(async () => (await fake(zumra)).state).toBe(1);
  await expect.poll(async () => (await fake(yigit)).state).toBe(1);
}

/** A segment's value in ms; null while it shows "—". */
async function seg(row: Locator, name: string): Promise<number | null> {
  const text = (await row.locator(`[data-seg="${name}"]`).textContent()) ?? "";
  const m = /^(-?\d+) ms$/.exec(text.trim());
  return m ? Number(m[1]) : null;
}

test.describe("?debug=1 latency panel", () => {
  test("both phones: the round trip and each part of a play and a YouTube pause, copied as JSON", async ({
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const { yigit, zumra } = await pair(context, { yigit: "?debug=1", zumra: "?debug=1" });

    // the chat column switches between the chat and the measurements; the chat keeps working
    await yigit.getByRole("button", { name: "Sohbet", exact: true }).click();
    await expect(yigit.getByTestId("chat-log")).toBeVisible();
    await expect(yigit.getByTestId("debug-panel")).toHaveCount(0);
    await yigit.getByRole("button", { name: "Ölçüm", exact: true }).click();

    for (const page of [yigit, zumra]) {
      await expect(page.getByTestId("debug-panel")).toBeVisible();
      // pings every 2 s; the other phone answers because it has the panel open too
      await expect(page.getByTestId("debug-partner")).toHaveText("Karşı telefon ölçüme katılıyor.", { timeout: 8000 });
      await expect(page.getByTestId("debug-rtt")).toContainText(/son \d+ ms · ortanca \d+ ms/);
    }

    await openVideo(yigit, `https://youtu.be/${VIDEO}?t=30`);
    await expect.poll(async () => (await fake(zumra)).videoId).toBe(VIDEO);
    await expect(rows(yigit, { dir: "out", kind: "video", origin: "app" })).toHaveCount(1);

    // Yiğit taps Play: Zümra's phone sends its parts back and his row adds up
    await yigit.getByTestId("toggle-play").click();
    const play = rows(yigit, { dir: "out", kind: "play", origin: "app" }).first();
    await expect.poll(() => seg(play, "total")).not.toBeNull();
    const [inputToSend, net, engine, player, total, own] = await Promise.all(
      ["inputToSend", "net", "engine", "player", "total", "ownPlayer"].map((n) => seg(play, n)),
    );
    expect(inputToSend).toBe(0); // our button sends at once
    expect(engine).not.toBeNull();
    expect(player).not.toBeNull();
    expect(net).not.toBeNull();
    expect(own).not.toBeNull();
    // the total is the sum of the parts (each rounded for display)
    expect(Math.abs(total! - (inputToSend! + net! + engine! + player!))).toBeLessThanOrEqual(2);
    // the fake player starts ~120 ms after play(); nothing else should add much
    expect(player!).toBeGreaterThanOrEqual(80);
    expect(total!).toBeLessThan(1500);

    const received = rows(zumra, { dir: "in", kind: "play", origin: "broadcast" }).first();
    await expect.poll(() => seg(received, "player")).not.toBeNull();

    // Zümra pauses on YouTube's own controls: sent once the 400 ms pause window has passed
    await expect.poll(() => following(zumra)).toBe(true);
    await zumra.evaluate(() => window.__zyFake!.userPause());
    const pause = rows(zumra, { dir: "out", kind: "pause", origin: "youtube" }).first();
    await expect(pause).toBeVisible();
    const pauseInput = await seg(pause, "inputToSend");
    expect(pauseInput!).toBeGreaterThanOrEqual(395);
    expect(pauseInput!).toBeLessThan(2000);
    await expect.poll(() => seg(pause, "total")).not.toBeNull();
    await expect(rows(yigit, { dir: "in", kind: "pause", origin: "broadcast" })).toHaveCount(1);

    // Copy: the JSON holds the rows, without device ids or clock readings
    await yigit.getByRole("button", { name: "Kopyala (JSON)" }).click();
    await expect(yigit.getByTestId("debug-copy-status")).toHaveText("Kopyalandı");
    const copied = await yigit.evaluate(() => navigator.clipboard.readText());
    const json = JSON.parse(copied) as { app: string; slot: string; rttMs: number[]; rows: Array<Record<string, unknown>> };
    expect(json.app).toBe("zy-debug");
    expect(json.slot).toBe("yigit");
    expect(json.rttMs.length).toBeGreaterThan(0);
    expect(json.rows.find((r) => r.kind === "play" && r.dir === "out")?.total).toEqual(expect.any(Number));
    expect(copied).not.toMatch(/Mono|"from"/);

    // Clipboard refused: the text is shown to select by hand
    await yigit.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new Error("denied"));
    });
    await yigit.getByRole("button", { name: "Kopyala (JSON)" }).click();
    await expect(yigit.getByTestId("debug-copy-status")).toContainText("Kopyalanamadı");
    await expect(yigit.getByLabel("Ölçüm kayıtları (JSON)")).toHaveValue(/"app": "zy-debug"/);

    // Clear empties the list
    await yigit.getByRole("button", { name: "Temizle" }).click();
    await expect(yigit.getByTestId("debug-row")).toHaveCount(0);
    await expect(yigit.getByText("Henüz kayıt yok.")).toBeVisible();
  });

  test("only one phone in debug mode: its own part is measured, the other phone stays silent", async ({ context }) => {
    const { yigit, zumra } = await pair(context, { yigit: "?debug=1", zumra: "" });
    await expect(zumra.getByTestId("debug-panel")).toHaveCount(0);

    await openVideo(yigit, `https://youtu.be/${VIDEO}?t=30`);
    await expect.poll(async () => (await fake(zumra)).videoId).toBe(VIDEO);
    await yigit.getByTestId("toggle-play").click();
    await expect.poll(async () => (await fake(zumra)).state).toBe(1);

    const play = rows(yigit, { dir: "out", kind: "play", origin: "app" }).first();
    await expect.poll(() => seg(play, "ownPlayer")).not.toBeNull();
    await yigit.waitForTimeout(2500); // pings went out; nobody answers
    expect(await seg(play, "total")).toBeNull();
    await expect(yigit.getByTestId("debug-partner")).toContainText("?debug=1 açık olmalı");
    await expect(yigit.getByTestId("debug-rtt")).toContainText("(0 örnek)");
  });

  test("both phones: what each player was told and did, the real distance between the videos, and two copies that pair", async ({
    context,
  }) => {
    test.setTimeout(120_000);
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const { yigit, zumra } = await pair(context, { yigit: "?debug=1", zumra: "?debug=1" });
    for (const page of [yigit, zumra]) {
      await expect(page.getByTestId("debug-p4")).toHaveAttribute("data-on", "1");
      await expect(page.getByTestId("debug-p4")).toHaveText("açık");
    }
    await playPausePlay(yigit, zumra);

    // Zümra's player was paused when Yiğit's second play came: P4 sent it ahead of the
    // room's timeline by its start latency, then started it; BUFFERING, then PLAYING
    const received = rows(zumra, { dir: "in", kind: "play", origin: "broadcast" }).first();
    await expect.poll(async () => (await stepsOf(received)).map((x) => x.what)).toEqual(["seekTo", "playVideo", "BUFFERING", "PLAYING"]);
    const [seek, play, buffering, playing] = await stepsOf(received);
    expect(seek.dt).toBeLessThan(5); // the engine acts as soon as the play arrives
    expect(play.dt).toBeGreaterThanOrEqual(seek.dt);
    // startLead before any learning (both positions are shown to the millisecond)
    expect(Math.abs((seek.t! - seek.room!) * 1000 - 150)).toBeLessThanOrEqual(2);
    // the fake player buffers ~120 ms after playVideo
    expect(playing.dt - buffering.dt).toBeGreaterThanOrEqual(100);
    expect(playing.dt).toBeLessThan(1000);
    // Yiğit's own play went the same way on his player
    const sent = rows(yigit, { dir: "out", kind: "play", origin: "app" }).first();
    await expect.poll(async () => (await stepsOf(sent)).map((x) => x.what)).toEqual(["seekTo", "playVideo", "BUFFERING", "PLAYING"]);
    // the panel shows the engine's learned numbers
    await expect(zumra.getByTestId("debug-start-lead")).toHaveText(/^\d+ ms$/);
    await expect(zumra.getByTestId("debug-corrections")).toHaveText("0");
    await expect(zumra.getByTestId("debug-drift")).toHaveText(/^([+−]\d+|0) ms$/);

    // the two copies: each names the other's tab, and the same event is out on one and in on the other
    await expect.poll(async () => (await offset(yigit))?.samples ?? 0, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
    await expect.poll(async () => (await offset(zumra))?.samples ?? 0, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
    const y = await copyJson(yigit);
    const z = await copyJson(zumra);
    expect([y.json.version, z.json.version]).toEqual([2, 2]);
    expect(y.json.tab).not.toBe(z.json.tab);
    expect(y.json.partnerTabs).toEqual([z.json.tab]);
    expect(z.json.partnerTabs).toEqual([y.json.tab]);
    expect([y.json.p4, z.json.p4]).toEqual([true, true]);
    const playsOut = y.json.rows.filter((r) => r.dir === "out" && r.kind === "play");
    expect(playsOut).toHaveLength(2);
    for (const out of y.json.rows.filter((r) => r.dir === "out")) {
      const inn = z.json.rows.find((r) => r.eventId === out.eventId);
      expect(inn, `${out.kind} ${out.eventId} on Zümra's copy`).toMatchObject({ dir: "in", kind: out.kind, origin: "broadcast" });
      // Zümra's report put exactly her numbers in Yiğit's row
      expect({ net: out.net, engine: out.engine, player: out.player }).toEqual({ net: inn!.net, engine: inn!.engine, player: inn!.player });
    }
    // the copy lists rows oldest first: the second play is the last one
    const second = z.json.rows.find((r) => r.eventId === playsOut[1].eventId)!;
    expect(second.steps.map((x) => x.what)).toEqual(["seekTo", "playVideo", "BUFFERING", "PLAYING"]);
    expect(y.json.offsets.every((o) => o.tab === z.json.tab)).toBe(true);
    expect(z.json.offsets.every((o) => o.tab === y.json.tab)).toBe(true);
    for (const c of [y, z]) expect(c.text).not.toMatch(/Mono|"from"/);

    // the distance between the videos, against the real one read on the machine's clock
    const measure = async () => {
      for (const page of [yigit, zumra]) await page.getByRole("button", { name: "Temizle" }).click();
      await expect.poll(async () => (await offset(yigit))?.samples ?? 0, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
      await expect.poll(async () => (await offset(zumra))?.samples ?? 0, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
      const real = await realDistance(yigit, zumra);
      const [oy, oz] = [(await offset(yigit))!, (await offset(zumra))!];
      expect([oy.mode, oz.mode]).toEqual(["playing", "playing"]);
      expect(Math.abs(oy.median - real), `Yiğit ${oy.median} vs real ${real}`).toBeLessThanOrEqual(oy.bound + 15);
      expect(Math.abs(oz.median + real), `Zümra ${oz.median} vs real ${-real}`).toBeLessThanOrEqual(oz.bound + 15);
      return { real, yigit: oy.median, zumra: oz.median };
    };
    const before = await measure();
    expect(Math.abs(before.real)).toBeLessThan(300);

    // Zümra's video jumps 0.6 s ahead: below every correction threshold, so it stays there
    await zumra.evaluate(() => window.__zyFake!.userSeek(window.__zyFake!.snapshot().time + 0.6));
    await expect.poll(async () => (await fake(zumra)).state).toBe(1);
    const after = await measure();
    expect(after.real - before.real).toBeGreaterThan(400);
    expect(after.real - before.real).toBeLessThan(650);
    expect(after.yigit).toBeGreaterThan(before.yigit + 400); // Zümra ahead, seen from Yiğit
    expect(after.zumra).toBeLessThan(before.zumra - 400); // and mirrored from Zümra
    await expect(zumra.getByTestId("debug-corrections")).toHaveText("0");
  });

  test("?debug=1&p4=0: P4 off on both phones, a remote play just starts the paused player", async ({ context }) => {
    const { yigit, zumra } = await pair(context, { yigit: "?debug=1&p4=0", zumra: "?debug=1&p4=0" });
    for (const page of [yigit, zumra]) {
      await expect(page.getByTestId("debug-p4")).toHaveAttribute("data-on", "0");
      await expect(page.getByTestId("debug-p4")).toHaveText("kapalı (?p4=0)");
      await expect(page.getByTestId("debug-partner-p4")).toHaveText("kapalı", { timeout: 8000 });
      await expect(page.getByTestId("debug-p4-mismatch")).toHaveCount(0);
    }
    await playPausePlay(yigit, zumra);
    // no seek ahead: playVideo is the first thing either player is told
    const received = rows(zumra, { dir: "in", kind: "play", origin: "broadcast" }).first();
    await expect.poll(async () => (await stepsOf(received)).map((x) => x.what)).toEqual(["playVideo", "BUFFERING", "PLAYING"]);
    const sent = rows(yigit, { dir: "out", kind: "play", origin: "app" }).first();
    await expect.poll(async () => (await stepsOf(sent)).map((x) => x.what)).toEqual(["playVideo", "BUFFERING", "PLAYING"]);
    expect(await p4Of(zumra)).toBe(false);
  });

  test("P4 set differently on the two phones is pointed out", async ({ context }) => {
    const { yigit, zumra } = await pair(context, { yigit: "?debug=1", zumra: "?debug=1&p4=0" });
    await expect(yigit.getByTestId("debug-p4")).toHaveText("açık");
    await expect(zumra.getByTestId("debug-p4")).toHaveText("kapalı (?p4=0)");
    await openVideo(yigit, `https://youtu.be/${VIDEO}?t=30`);
    await expect.poll(async () => (await fake(zumra)).videoId).toBe(VIDEO);
    for (const page of [yigit, zumra]) await expect(page.getByTestId("debug-p4-mismatch")).toBeVisible({ timeout: 8000 });
  });

  test("without ?debug=1 there is no panel and no debug traffic; ?p4=0 alone changes nothing", async ({ context }) => {
    const { yigit, zumra } = await pair(context, { yigit: "?p4=0", zumra: "" });
    // listen on the test bus for "dbg" messages
    await zumra.evaluate(() => {
      const w = window as unknown as { __dbgSeen: number };
      w.__dbgSeen = 0;
      const ch = new BroadcastChannel("zy-test-bus");
      ch.onmessage = (e: MessageEvent<{ kind?: string }>) => {
        if (e.data?.kind === "dbg") w.__dbgSeen++;
      };
    });

    await openVideo(yigit, `https://youtu.be/${VIDEO}?t=30`);
    await expect.poll(async () => (await fake(zumra)).videoId).toBe(VIDEO);
    await yigit.getByTestId("toggle-play").click();
    await expect.poll(async () => (await fake(zumra)).state).toBe(1);
    await expect.poll(() => following(zumra)).toBe(true);
    await zumra.evaluate(() => window.__zyFake!.userPause());
    await expect.poll(async () => (await fake(yigit)).state).toBe(2);
    await yigit.waitForTimeout(2500);

    for (const page of [yigit, zumra]) await expect(page.getByTestId("debug-panel")).toHaveCount(0);
    expect(await zumra.evaluate(() => (window as unknown as { __dbgSeen: number }).__dbgSeen)).toBe(0);
    // P4 stays on: ?p4=0 counts only together with ?debug=1
    for (const page of [yigit, zumra]) expect(await p4Of(page)).toBe(true);
  });
});
