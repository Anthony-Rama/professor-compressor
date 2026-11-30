const { test, expect } = require("@playwright/test");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { openSession, ffmpeg } = require("./helpers.cjs");

// The harness target is about 1.08 MB, so with sound: 30 s is low quality,
// 60 s needs the 240p mode and 150 s cannot fit even at 240p.
let fixtures;
test.beforeAll(() => {
  fixtures = mkdtempSync(join(tmpdir(), "compressor-quality-"));
  for (const seconds of [30, 60, 150]) {
    ffmpeg(
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x240:rate=15",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000",
      "-t",
      String(seconds),
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "0",
      "-c:a",
      "aac",
      join(fixtures, `long-${seconds}.mp4`),
    );
  }
});
test.afterAll(() => rmSync(fixtures, { recursive: true, force: true }));

async function choose(page, seconds) {
  await page.locator("#clips").setInputFiles(join(fixtures, `long-${seconds}.mp4`));
  await expect(page.locator(".file-status").first()).toHaveText("Ready");
  // The length is read in the background after selection.
  await page.waitForTimeout(500);
}

test("quality plan matches the encoder's limits", async ({ page, request }) => {
  await openSession(page, request);
  const plans = await page.evaluate(async () => {
    const { qualityPlan } = await import("/brand/shared.js");
    const target = 20552089; // 19.6 MiB
    return {
      short: qualityPlan(target, 85).mode,
      eightMinutes: qualityPlan(target, 480),
      silentEightMinutes: qualityPlan(target, 480, false).mode,
      twentyFiveMinutes: qualityPlan(target, 1498.6),
      hour: qualityPlan(target, 3600).mode,
    };
  });
  expect(plans.short).toBe("standard");
  expect(plans.eightMinutes).toMatchObject({ mode: "low", audioKbps: 96, minVideoKbps: 100 });
  expect(plans.silentEightMinutes).toBe("standard");
  expect(plans.twentyFiveMinutes).toMatchObject({
    mode: "reduced",
    audioKbps: 32,
    minVideoKbps: 40,
  });
  expect(plans.twentyFiveMinutes.videoKbps).toBeGreaterThanOrEqual(70);
  expect(plans.hour).toBe("too_long");
});

test("low quality asks first and Go back starts nothing", async ({ page, request }) => {
  const reports = [];
  await page.route("**/upload/*/progress", async (route) => {
    reports.push(JSON.parse(route.request().postData()).event);
    await route.continue();
  });
  await openSession(page, request);
  await choose(page, 30);
  await page.locator("#submit").click();
  const dialog = page.locator("#quality-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Some videos will look low quality");
  await expect(dialog).toContainText("long-30.mp4");
  await expect(dialog.locator(".quality-item")).toContainText(["30 sec"]);
  await expect(dialog.locator(".quality-tag")).toHaveText(["Low quality"]);
  await expect(page.locator("#quality-confirm")).toBeFocused();
  await page.locator("#quality-back").click();
  await expect(dialog).toBeHidden();
  await expect(page.locator("#submit")).toBeEnabled();
  expect(reports).not.toContain("started");

  await page.locator("#submit").click();
  await page.locator("#quality-confirm").click();
  await expect(page.locator("#phase-title")).toHaveText("Delivered to Discord", {
    timeout: 120000,
  });
});

test("too-long clips can be confirmed at 240p and still fit", async ({ page, request }) => {
  const events = [];
  await page.route("**/upload/*/events", async (route) => {
    events.push(route.request().postData() || "");
    await route.continue();
  });
  await openSession(page, request);
  await choose(page, 60);
  await page.locator("#submit").click();
  await expect(page.locator("#quality-dialog .quality-tag")).toHaveText(["Very low · 240p"]);
  await page.locator("#quality-confirm").click();
  await expect(page.locator("#phase-title")).toHaveText("Delivered to Discord", {
    timeout: 120000,
  });
  const sent = events.join("\n");
  expect(sent).toContain('"quality_mode":"reduced"');
  expect(sent).toMatch(/"output_height":240\b/);
});

test("a clip too long even for 240p offers only Go back", async ({ page, request }) => {
  await openSession(page, request);
  await choose(page, 150);
  await page.locator("#submit").click();
  const dialog = page.locator("#quality-dialog");
  await expect(dialog).toContainText("A video is too long to send");
  await expect(dialog.locator(".quality-item")).toContainText(["3 min"]);
  await expect(dialog.locator(".quality-tag")).toHaveText(["Too long"]);
  await expect(dialog).toHaveAttribute("data-state", "block");
  await expect(page.locator("#quality-confirm")).toBeHidden();
  await expect(page.locator("#quality-back")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.locator("#submit")).toBeEnabled();
});

test("repeated submits while asking still send one batch", async ({ page, request }) => {
  const session = await openSession(page, request);
  let posts = 0;
  await page.route("**" + session.path, (route) => {
    if (route.request().method() === "POST") posts++;
    return route.continue();
  });
  await choose(page, 30);
  await page.evaluate(() => {
    document.querySelector("#upload").requestSubmit();
    document.querySelector("#upload").requestSubmit();
  });
  await expect(page.locator("#quality-dialog")).toBeVisible();
  await page.locator("#quality-confirm").click();
  await expect(page.locator("#phase-title")).toHaveText("Delivered to Discord", {
    timeout: 120000,
  });
  expect(posts).toBe(1);
});
