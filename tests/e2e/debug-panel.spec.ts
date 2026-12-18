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

  test("without ?debug=1 there is no panel and no debug traffic", async ({ context }) => {
    const { yigit, zumra } = await pair(context, { yigit: "", zumra: "" });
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
    await zumra.evaluate(() => window.__zyFake!.userPause());
    await expect.poll(async () => (await fake(yigit)).state).toBe(2);
    await yigit.waitForTimeout(2500);

    for (const page of [yigit, zumra]) await expect(page.getByTestId("debug-panel")).toHaveCount(0);
    expect(await zumra.evaluate(() => (window as unknown as { __dbgSeen: number }).__dbgSeen)).toBe(0);
  });
});
