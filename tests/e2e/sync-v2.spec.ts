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
  v2?: { version: number; samples: { cold: number; resume: number; resumeSeek: number } };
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
      await expect(page.getByTestId("debug-sync")).toContainText("v2 deneme (sürüm 1");
      await expect(page.getByTestId("debug-partner-sync")).toHaveAttribute("data-mode", "v2", { timeout: 8000 });
      await expect(page.getByTestId("debug-sync-mismatch")).toHaveCount(0);
      // the P4 line is replaced by the prototype's
      await expect(page.getByTestId("debug-p4")).toHaveCount(0);
      expect(await engineOf(page)).toMatchObject({ startComp: false, v2: { version: 1 } });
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
      expect((await engineOf(page)).v2!.samples).toEqual({ cold: 1, resume: 1, resumeSeek: 0 });
    }

    // the copy names the mode, what v2 learned and the other phone
    await yigit.getByRole("button", { name: "Kopyala (JSON)" }).click();
    await expect(yigit.getByTestId("debug-copy-status")).toHaveText("Kopyalandı");
    const json = JSON.parse(await yigit.evaluate(() => navigator.clipboard.readText())) as Record<string, unknown>;
    expect(json).toMatchObject({
      app: "zy-debug",
      version: 2,
      sync: "v2",
      v2: { version: 1, thresholdMs: 300, samples: { cold: 1, resume: 1, resumeSeek: 0 } },
      partnerSync: { mode: "v2", ver: 1 },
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
      const w = window as unknown as { __dbgSeen: number };
      w.__dbgSeen = 0;
      const ch = new BroadcastChannel("zy-test-bus");
      ch.onmessage = (e: MessageEvent<{ kind?: string }>) => {
        if (e.data?.kind === "dbg") w.__dbgSeen++;
      };
    });
    await playAndPause(yigit, zumra);
    await yigit.getByTestId("toggle-play").click();
    await expect.poll(async () => (await fake(zumra)).state).toBe(1);
    await yigit.waitForTimeout(1000);
    for (const page of [yigit, zumra]) {
      await expect(page.getByTestId("debug-panel")).toHaveCount(0);
      const e = await engineOf(page);
      expect(e.startComp).toBe(true);
      expect("v2" in e).toBe(false);
    }
    expect(await zumra.evaluate(() => (window as unknown as { __dbgSeen: number }).__dbgSeen)).toBe(0);
  });
});
