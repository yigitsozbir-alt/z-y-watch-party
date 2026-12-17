import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * Two people in one room. Both pages share one browser context, so the test
 * build's BroadcastChannel bus and localStorage "database" connect them.
 */

const VIDEO = "dQw4w9WgXcQ";
const VIDEO_2 = "9bZkp7q19f0";

type Who = "Yiğit" | "Zümra";

async function login(page: Page, who: Who, query = "") {
  await page.goto(`/${query}`);
  await page.getByRole("radio", { name: who }).click();
  await page.getByLabel("Erişim kodu").fill("1234");
  await page.getByRole("button", { name: "Odaya gir" }).click();
  await expect(page.getByTestId("chat-log")).toBeVisible();
}

async function pair(context: BrowserContext, opts: { zumraQuery?: string } = {}) {
  const yigit = await context.newPage();
  const zumra = await context.newPage();
  await login(yigit, "Yiğit");
  await login(zumra, "Zümra", opts.zumraQuery ?? "");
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

/** Media time on both phones, sampled in parallel. */
async function drift(a: Page, b: Page) {
  const [x, y] = await Promise.all([fake(a), fake(b)]);
  return { a: x, b: y, delta: Math.abs(x.time - y.time) };
}

async function expectInSync(a: Page, b: Page, opts: { playing: boolean; tolerance?: number }) {
  const want = opts.playing ? 1 : 2;
  await expect
    .poll(
      async () => {
        const d = await drift(a, b);
        return d.a.state === want && d.b.state === want && d.delta < (opts.tolerance ?? 0.6);
      },
      { timeout: 10_000, intervals: [200] },
    )
    .toBe(true);
}

test.describe("Z&Y watch party", () => {
  test("login validates the access code", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByText("Two hearts. One screen.")).toBeVisible();
    await page.getByRole("radio", { name: "Yiğit" }).click();
    await page.getByLabel("Erişim kodu").fill("0000");
    await page.getByRole("button", { name: "Odaya gir" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Kod hatalı" })).toBeVisible();
    await page.getByLabel("Erişim kodu").fill("1234");
    await page.getByRole("button", { name: "Odaya gir" }).click();
    await expect(page.getByTestId("chat-log")).toBeVisible();
  });

  test("two phones join, see each other and play / pause / seek together", async ({ context }) => {
    const { yigit, zumra } = await pair(context);

    await openVideo(yigit, `https://youtu.be/${VIDEO}?t=30`);
    await expect.poll(async () => (await fake(zumra)).videoId).toBe(VIDEO);

    // Play on one phone -> plays on the other
    await yigit.getByTestId("toggle-play").click();
    await expectInSync(yigit, zumra, { playing: true });
    await expect(zumra.getByTestId("toast")).toContainText("Yiğit");
    expect((await fake(zumra)).time).toBeGreaterThanOrEqual(30);

    // Pause on the other phone
    await zumra.getByTestId("toggle-play").click();
    await expectInSync(yigit, zumra, { playing: false, tolerance: 0.4 });

    // +10 s on one phone, while paused
    const before = (await fake(yigit)).time;
    await zumra.getByRole("button", { name: "10 saniye ileri" }).click();
    await expect.poll(async () => (await fake(yigit)).time, { timeout: 5000 }).toBeGreaterThan(before + 9);
    await expectInSync(yigit, zumra, { playing: false, tolerance: 0.4 });

    // Back to playing, then scrub on YouTube's own controls (not our buttons)
    await yigit.getByTestId("toggle-play").click();
    await expectInSync(yigit, zumra, { playing: true });
    await yigit.evaluate(() => window.__zyFake!.userSeek(200));
    await expect.poll(async () => (await fake(zumra)).time, { timeout: 6000 }).toBeGreaterThan(199);
    await expectInSync(yigit, zumra, { playing: true });

    // Pause on YouTube's own controls
    await zumra.evaluate(() => window.__zyFake!.userPause());
    await expectInSync(yigit, zumra, { playing: false, tolerance: 0.4 });

    // A new video replaces the old one on both phones
    await yigit.getByRole("button", { name: "Video değiştir" }).click();
    await openVideo(yigit, `https://www.youtube.com/watch?v=${VIDEO_2}`);
    await expect.poll(async () => (await fake(zumra)).videoId).toBe(VIDEO_2);

    // No event storm: once the new video is stored, the shared state stays put (no ping-pong)
    const stored = () => yigit.evaluate(() => localStorage.getItem("zy-test-state"));
    await expect.poll(stored).toContain(VIDEO_2);
    const settled = await stored();
    await yigit.waitForTimeout(2500);
    expect(await stored()).toBe(settled);
  });

  test("chat messages and emoji reactions show on both phones", async ({ context }) => {
    const { yigit, zumra } = await pair(context);

    await yigit.getByLabel("Mesaj").fill("Hazır mısın? ❤️");
    await yigit.getByLabel("Mesaj").press("Enter");
    await expect(zumra.getByTestId("chat-log")).toContainText("Hazır mısın? ❤️");
    await expect(yigit.getByTestId("chat-log")).toContainText("Hazır mısın? ❤️");

    await zumra.getByLabel("Mesaj").fill("Hazırım 🍿");
    await zumra.getByRole("button", { name: "Gönder", exact: true }).click();
    await expect(yigit.getByTestId("chat-log")).toContainText("Hazırım 🍿");
    await expect(yigit.locator('[data-testid="chat-message"][data-mine="false"]')).toHaveCount(1);

    await zumra.getByRole("button", { name: "😍 tepkisi gönder" }).click();
    await expect(yigit.locator('[data-testid="reaction-layer"] [data-emoji="😍"]')).toHaveCount(1);
    await expect(zumra.locator('[data-testid="reaction-layer"] [data-emoji="😍"]')).toHaveCount(1);

    // History survives a reload
    await zumra.reload();
    await expect(zumra.getByTestId("chat-log")).toContainText("Hazır mısın? ❤️");
    await expect(zumra.getByTestId("chat-log")).toContainText("Hazırım 🍿");
  });

  test("a reload keeps the video and the position", async ({ context }) => {
    const { yigit, zumra } = await pair(context);
    await openVideo(yigit, `https://youtu.be/${VIDEO}?t=60`);
    await expect.poll(async () => (await fake(zumra)).videoId).toBe(VIDEO);
    await yigit.getByTestId("toggle-play").click();
    await expectInSync(yigit, zumra, { playing: true });
    await zumra.waitForTimeout(2000);

    await zumra.reload();
    await expect(zumra.getByTestId("chat-log")).toBeVisible();
    await expect.poll(async () => (await fake(zumra)).videoId, { timeout: 10_000 }).toBe(VIDEO);
    await expectInSync(yigit, zumra, { playing: true, tolerance: 0.8 });
    expect((await fake(zumra)).time).toBeGreaterThan(61);
  });

  test("blocked autoplay shows a play button, one tap joins in sync", async ({ context }) => {
    const { yigit, zumra } = await pair(context, { zumraQuery: "?autoplay=blocked" });
    await openVideo(yigit, `https://youtu.be/${VIDEO}`);
    await expect.poll(async () => (await fake(zumra)).videoId).toBe(VIDEO);
    await yigit.getByTestId("toggle-play").click();

    const join = zumra.getByRole("button", { name: "Yiğit ile izlemeye katıl" });
    await expect(join).toBeVisible({ timeout: 10_000 });
    expect((await fake(zumra)).state).not.toBe(1); // really blocked
    await join.click();
    await expectInSync(yigit, zumra, { playing: true, tolerance: 0.8 });
    await expect(zumra.getByTestId("join-banner")).toBeHidden();
    // the tap must not have restarted or paused the room for Yiğit
    expect((await fake(yigit)).state).toBe(1);
  });

  test("reconnects after a dropped connection and catches up", async ({ context }) => {
    const { yigit, zumra } = await pair(context);
    await openVideo(yigit, `https://youtu.be/${VIDEO}`);
    await expect.poll(async () => (await fake(zumra)).videoId).toBe(VIDEO);
    await yigit.getByTestId("toggle-play").click();
    await expectInSync(yigit, zumra, { playing: true });

    // Zümra's phone loses the network
    await zumra.evaluate(() => {
      Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false });
      window.dispatchEvent(new Event("offline"));
    });
    await expect(zumra.getByTestId("connection-banner")).toBeVisible();
    await expect(yigit.getByTestId("presence-zumra")).toHaveAttribute("data-online", "false", { timeout: 6000 });

    // Meanwhile Yiğit pauses, jumps ahead and writes
    await yigit.getByTestId("toggle-play").click();
    await yigit.getByRole("button", { name: "10 saniye ileri" }).click();
    await yigit.getByLabel("Mesaj").fill("Neredesin?");
    await yigit.getByLabel("Mesaj").press("Enter");
    await yigit.waitForTimeout(800);
    expect((await fake(zumra)).state).toBe(1); // still playing, unaware

    // Network is back
    await zumra.evaluate(() => {
      Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true });
      window.dispatchEvent(new Event("online"));
    });
    await expect(zumra.getByTestId("connection-banner")).toBeHidden({ timeout: 10_000 });
    await expectInSync(yigit, zumra, { playing: false, tolerance: 0.4 });
    await expect(zumra.getByTestId("chat-log")).toContainText("Neredesin?");
    await expect(yigit.getByTestId("presence-zumra")).toHaveAttribute("data-online", "true");
  });

  test("stays in sync when one phone's clock is 5 s off", async ({ context }) => {
    const yigit = await context.newPage();
    const zumra = await context.newPage();
    await zumra.addInitScript(() => {
      const real = Date.now.bind(Date);
      Date.now = () => real() + 5000;
    });
    await login(yigit, "Yiğit");
    await login(zumra, "Zümra");
    await openVideo(yigit, `https://youtu.be/${VIDEO}`);
    await expect.poll(async () => (await fake(zumra)).videoId).toBe(VIDEO);
    await zumra.getByTestId("toggle-play").click();
    await expectInSync(yigit, zumra, { playing: true });
    await yigit.waitForTimeout(3000);
    const d = await drift(yigit, zumra);
    expect(d.delta).toBeLessThan(0.6);
  });

  test("mobile layout: nothing overflows or overlaps on an iPhone screen", async ({ context }) => {
    const { yigit } = await pair(context, { zumraQuery: "?autoplay=blocked" });
    await openVideo(yigit, `https://youtu.be/${VIDEO}`);
    await expect.poll(async () => (await fake(yigit)).videoId).toBe(VIDEO);

    const layout = await yigit.evaluate(() => {
      const r = (sel: string) => document.querySelector(sel)!.getBoundingClientRect();
      const composer = (document.getElementById("zy-chat") as HTMLElement).getBoundingClientRect();
      return {
        overflowX: document.documentElement.scrollWidth > window.innerWidth,
        appScroll: (document.querySelector(".zy-app") as HTMLElement).scrollHeight - window.innerHeight,
        composerBottom: composer.bottom,
        vh: window.innerHeight,
        player: r('[data-testid="player-host"]'),
        controls: r('[data-testid="controls"]'),
        chat: r('[data-testid="chat-log"]'),
      };
    });
    expect(layout.overflowX).toBe(false);
    expect(layout.appScroll).toBeLessThanOrEqual(1);
    expect(layout.composerBottom).toBeLessThanOrEqual(layout.vh);
    expect(layout.controls.top).toBeGreaterThanOrEqual(layout.player.bottom - 1);
    expect(layout.chat.top).toBeGreaterThanOrEqual(layout.controls.bottom - 1);
    expect(layout.chat.height).toBeGreaterThan(80);
  });

  test("all reactions fit on a small iPhone; desktop puts the video left, chat right", async ({ browser }) => {
    const small = await browser.newContext({ viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true });
    const phone = await small.newPage();
    await login(phone, "Yiğit");
    const bar = await phone.getByRole("toolbar", { name: "Tepkiler" }).evaluate((el) => {
      const r = el.getBoundingClientRect();
      const buttons = [...el.querySelectorAll("button")].map((b) => b.getBoundingClientRect());
      return { scroll: el.scrollWidth - el.clientWidth, right: r.right, last: buttons.at(-1)!.right, minW: Math.min(...buttons.map((b) => b.width)) };
    });
    expect(bar.scroll).toBeLessThanOrEqual(0);
    expect(bar.last).toBeLessThanOrEqual(bar.right + 0.5);
    expect(bar.minW).toBeGreaterThanOrEqual(40);
    await small.close();

    const wide = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const desk = await wide.newPage();
    await login(desk, "Zümra");
    const cols = await desk.evaluate(() => ({
      player: document.querySelector('[data-testid="player-host"]')!.getBoundingClientRect().left,
      chat: document.querySelector('[data-testid="chat-log"]')!.getBoundingClientRect().left,
    }));
    expect(cols.player).toBeLessThan(cols.chat);
    await wide.close();
  });
});
