// Page-scope values that page.evaluate callbacks store on window and read back.
/* global reporter, stallChanges, stalls, encodingDone, finishEncoding, operation, done */
const { test, expect } = require("@playwright/test");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { openSession, padWithFreeBox, testPatternClip } = require("./helpers.cjs");

const operator = { username: "admin", password: "browser-test-only-operator-password" };
const auth = {
  Authorization:
    "Basic " + Buffer.from(operator.username + ":" + operator.password).toString("base64"),
};
let fixtures;
test.beforeAll(() => {
  fixtures = mkdtempSync(join(tmpdir(), "compressor-observability-"));
  testPatternClip(join(fixtures, "small.mp4"), { options: ["-crf", "35"] });
  padWithFreeBox(join(fixtures, "small.mp4"), join(fixtures, "oversized.mp4"), 1_200_000);
  writeFileSync(join(fixtures, "damaged.mp4"), Buffer.from("not-a-video"));
});
test.afterAll(() => rmSync(fixtures, { recursive: true, force: true }));

// Also wait for the optional diagnostics module, so reports from the page are collected.
async function open(page, request) {
  const loaded = page.waitForResponse((r) => r.url().endsWith("/brand/diagnostics.js"));
  const session = await openSession(page, request);
  await loaded;
  return session;
}
async function data(request, reference) {
  return (await request.get("/ops/data?tests=1&reference=" + reference, { headers: auth })).json();
}

test("session history correlates browser and server delivery without content", async ({
  page,
  request,
}) => {
  const reports = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/events")) reports.push(r.postData());
  });
  const session = await open(page, request);
  await page.locator("#caption").fill("private-caption-not-for-logs");
  await page.locator("#clips").setInputFiles(join(fixtures, "small.mp4"));
  await page.locator("#submit").click();
  await expect(page.locator("#page-heading")).toHaveText("Delivered to Discord");
  await expect
    .poll(async () => (await data(request, session.reference)).sessions[0]?.status)
    .toBe("delivered");
  await expect
    .poll(async () =>
      (await data(request, session.reference)).events.some((e) => e.event === "client_complete"),
    )
    .toBe(true);
  // Browser event batches and completion telemetry travel independently.
  // Completion arriving first does not mean the file-ready batch is missing.
  await expect
    .poll(async () =>
      (await data(request, session.reference)).events.some(
        (e) => e.event === "file_ready" && e.source === "browser",
      ),
    )
    .toBe(true);
  const result = await data(request, session.reference);
  expect(result.groups.error_code).toEqual([]);
  expect(result.timings.relay_receive_seconds.samples).toBe(1);
  expect(result.events.some((e) => e.event === "delivered" && e.source === "server")).toBe(true);
  expect(result.events.some((e) => e.event === "file_ready" && e.source === "browser")).toBe(true);
  expect(result.events.filter((e) => e.run_id).every((e) => /^[0-9a-f]{32}$/.test(e.run_id))).toBe(
    true,
  );
  expect(JSON.stringify(result)).not.toContain("small.mp4");
  expect(JSON.stringify(reports)).not.toContain("private-caption-not-for-logs");
});

test("failed validation shows searchable reference and a specific error code", async ({
  page,
  request,
}) => {
  const session = await open(page, request);
  await page.locator("#clips").setInputFiles(join(fixtures, "damaged.mp4"));
  await page.locator("#submit").click();
  await expect(page.locator("#message")).toContainText(session.reference);
  await expect
    .poll(async () =>
      (await data(request, session.reference)).events.some(
        (e) => e.data.error_code === "INVALID_SIGNATURE",
      ),
    )
    .toBe(true);
  const result = await data(request, session.reference);
  expect(result.sessions[0].status).toBe("client_failed");
  expect(JSON.stringify(result.events)).not.toContain("damaged.mp4");
});

test("synchronous telemetry errors and unavailable event transport cannot fail delivery", async ({
  page,
  request,
}) => {
  await page.addInitScript(() => {
    const original = window.fetch;
    window.fetch = (url, options) => {
      if (String(url).endsWith("/telemetry") || String(url).endsWith("/events"))
        throw new TypeError("injected diagnostic transport failure");
      return original(url, options);
    };
  });
  await open(page, request);
  await page.locator("#clips").setInputFiles(join(fixtures, "small.mp4"));
  await page.locator("#submit").click();
  await expect(page.locator("#page-heading")).toHaveText("Delivered to Discord");
  await expect(page.locator("#message")).toHaveClass("message success");
});

test("optional diagnostics module can be unavailable without breaking compression", async ({
  page,
  request,
}) => {
  await page.route("**/brand/diagnostics.js", (route) => route.abort());
  const session = await (await request.post("/test/session")).json();
  await page.goto(session.path);
  await expect(page.locator("#clips")).toBeEnabled();
  await page.locator("#clips").setInputFiles(join(fixtures, "oversized.mp4"));
  await page.locator("#submit").click();
  await expect(page.locator("#page-heading")).toHaveText("Delivered to Discord");
});

for (const failAll of [false, true])
  test(`null engine startup rejection without diagnostics, fail all: ${failAll}`, async ({
    page,
    request,
  }) => {
    await page.route("**/brand/diagnostics.js", (route) => route.abort());
    await page.addInitScript((failAll) => {
      const send = Worker.prototype.postMessage;
      let loads = 0;
      Worker.prototype.postMessage = function (message, ...rest) {
        if (message?.type === "LOAD" && (++loads === 1 || failAll)) {
          queueMicrotask(() =>
            this.onmessage?.({ data: { id: message.id, type: "ERROR", data: null } }),
          );
          return;
        }
        return send.call(this, message, ...rest);
      };
    }, failAll);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const session = await (await request.post("/test/session")).json();
    await page.goto(session.path);
    await expect(page.locator("#clips")).toBeEnabled();
    await page.locator("#clips").setInputFiles(join(fixtures, "oversized.mp4"));
    await page.locator("#submit").click();
    if (failAll) {
      await expect(page.locator("#phase-title")).toHaveText("Action needed");
      await expect(page.locator("#submit")).toBeEnabled();
      await expect(page.locator("#message")).toContainText("video engine failed to load");
    } else await expect(page.locator("#page-heading")).toHaveText("Delivered to Discord");
    expect(errors).toEqual([]);
  });

for (const width of [375, 1440]) {
  test(`protected dashboard renders and filters test history at ${width}px`, async ({
    browser,
    request,
  }) => {
    const response = await request.get("/ops/data");
    expect(response.status()).toBe(401);
    const context = await browser.newContext({
      httpCredentials: operator,
      viewport: { width, height: 900 },
    });
    try {
      const page = await context.newPage();
      const sample = await open(page, request);
      await page.locator("#clips").setInputFiles(join(fixtures, "small.mp4"));
      await page.locator("#submit").click();
      await expect(page.locator("#page-heading")).toHaveText("Delivered to Discord");
      await page.goto("http://127.0.0.1:18764/ops");
      await expect(page.locator("#status")).toContainText("Updated");
      await expect(page.locator('[data-metric="connected_servers"] .metric-value')).toHaveText(
        "57",
      );
      const publicView = await (await request.get("/ops/data", { headers: auth })).json();
      expect(publicView.totals.sessions).toBe(0);
      expect(publicView.runtime.connected_servers).toBe(57);
      await expect(page.locator("#notice")).toBeVisible();
      await page.locator("#tests").check();
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await page.screenshot({ path: `/tmp/professor-ops-${width}.png`, fullPage: true });
      await page.getByRole("tab", { name: "Sessions", exact: true }).click();
      await expect(page.locator("#sessions")).toContainText("PC-");
      await page.getByRole("button", { name: sample.reference, exact: true }).click();
      await expect(page.locator("#events")).toContainText("delivered");
      await expect(page.locator("#lookup-status")).toContainText(sample.reference);
      await expect(page.locator("#lookup-export")).toBeEnabled();
      await page.screenshot({ path: `/tmp/professor-ops-sessions-${width}.png`, fullPage: true });
      for (const name of ["Failures", "Performance", "Growth", "Usage", "System", "Overview"]) {
        await page.getByRole("tab", { name, exact: true }).click();
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          name,
        ).toBe(true);
      }
      const overflow = await page.evaluate(() =>
        Array.from(document.querySelectorAll("main,form,label,input,select,.tables,.scroll,table"))
          .filter((el) => el.getBoundingClientRect().right > innerWidth)
          .map((el) => ({ tag: el.tagName, id: el.id, width: el.getBoundingClientRect().width })),
      );
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        JSON.stringify(overflow),
      ).toBe(true);
    } finally {
      await context.close();
    }
  });
}

test("queued events keep their original run when a new attempt starts", async ({
  page,
  request,
}) => {
  await open(page, request);
  const result = await page.evaluate(async () => {
    const { createDiagnostics } = await import("/brand/diagnostics.js");
    const original = window.fetch,
      batches = [];
    window.fetch = (_url, options) => {
      batches.push(JSON.parse(options.body));
      return Promise.resolve(new Response("{}"));
    };
    try {
      const reporter = createDiagnostics("test", "PC-test");
      const first = reporter.begin();
      for (let i = 0; i < 45; i++) reporter.emit("stage_started", 1, { stage: "encoding" });
      const second = reporter.begin();
      reporter.emit("stage_started", 2, { stage: "metadata" });
      reporter.flush();
      reporter.flush();
      reporter.flush();
      return { first, second, batches };
    } finally {
      window.fetch = original;
    }
  });
  expect(
    result.batches.flatMap((b) => b.events.filter((e) => e.file_index === 1).map(() => b.run_id)),
  ).toEqual(Array(45).fill(result.first));
  expect(result.batches.find((b) => b.events.some((e) => e.file_index === 2)).run_id).toBe(
    result.second,
  );
});

test("cancelled diagnostic step stays cancellation rather than encoder failure", async ({
  page,
  request,
}) => {
  await open(page, request);
  const result = await page.evaluate(async () => {
    const { createDiagnostics } = await import("/brand/diagnostics.js");
    const original = window.fetch,
      events = [];
    window.fetch = (_url, options) => {
      events.push(...JSON.parse(options.body).events);
      return Promise.resolve(new Response("{}"));
    };
    try {
      const reporter = createDiagnostics("test", "PC-test");
      reporter.begin();
      try {
        await reporter.step(
          "engine",
          0,
          async () => {
            throw new DOMException("cancelled", "AbortError");
          },
          "ENGINE_LOAD_FAILED",
        );
      } catch (_) {}
      reporter.flush();
      return events;
    } finally {
      window.fetch = original;
    }
  });
  expect(result.find((e) => e.event === "stage_finished").data).toMatchObject({
    error_code: "CANCELLED",
    outcome: "cancelled",
  });
});

test("worker strings and immutable errors retain safe categories and file context", async ({
  page,
  request,
}) => {
  await open(page, request);
  const result = await page.evaluate(async () => {
    const { createDiagnostics } = await import("/brand/diagnostics.js");
    const original = window.fetch,
      events = [],
      results = [];
    window.fetch = (_url, options) => {
      events.push(...JSON.parse(options.body).events);
      return Promise.resolve(new Response("{}"));
    };
    try {
      const values = [
        "RuntimeError: memory access out of bounds private-marker",
        "private-marker encoder failure",
        null,
        42,
        Object.freeze(new Error("allocation failed private-marker")),
        Object.freeze(
          Object.assign(new Error("private-marker"), { diagnosticCode: "ENCODE_FAILED" }),
        ),
        new DOMException("private-marker", "AbortError"),
      ];
      for (const value of values) {
        const reporter = createDiagnostics("test", "PC-test");
        reporter.begin();
        try {
          await reporter.step(
            "encoding",
            3,
            async () => {
              throw value;
            },
            "ENCODE_FAILED",
          );
        } catch (error) {
          results.push({ code: reporter.code(error), file: error.diagnosticFileIndex });
          reporter.fail(error);
        }
      }
      return { results, events };
    } finally {
      window.fetch = original;
    }
  });
  expect(result.results).toEqual(
    [
      "WASM_TRAP",
      "ENCODE_FAILED",
      "ENCODE_FAILED",
      "ENCODE_FAILED",
      "BROWSER_MEMORY",
      "ENCODE_FAILED",
      "CANCELLED",
    ].map((code) => ({ code, file: 3 })),
  );
  expect(result.events.filter((e) => e.event === "client_failed")).toHaveLength(7);
  expect(
    result.events
      .filter((e) => e.event !== "stage_started" || e.data.stage !== "validation")
      .every((e) => e.file_index === 3),
  ).toBe(true);
  expect(JSON.stringify(result.events)).not.toContain("private-marker");
});

test("real worker string rejection reports encoding failure without uploading media", async ({
  page,
  request,
}) => {
  await page.addInitScript(() => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...rest) {
      if (message?.type === "EXEC") {
        queueMicrotask(() =>
          this.onmessage?.({
            data: {
              id: message.id,
              type: "ERROR",
              data: "RuntimeError: memory access out of bounds private-worker-marker",
            },
          }),
        );
        return;
      }
      return send.call(this, message, ...rest);
    };
  });
  const session = await open(page, request);
  await page.locator("#clips").setInputFiles(join(fixtures, "oversized.mp4"));
  await page.locator("#submit").click();
  await expect(page.locator("#phase-title")).toHaveText("Action needed");
  // The compact /failure alert can arrive before the richer /events batch.
  await expect
    .poll(async () =>
      (await data(request, session.reference)).events.some(
        (e) => e.event === "client_failed" && e.file_index === 1,
      ),
    )
    .toBe(true);
  const result = await data(request, session.reference);
  expect(result.events.find((e) => e.event === "client_failed")).toMatchObject({
    file_index: 1,
    data: { stage: "encoding", error_code: "WASM_TRAP", engine_signal: "wasm_bounds" },
  });
  expect(result.events.some((e) => e.event === "delivered" || e.event === "file_ready")).toBe(
    false,
  );
  expect(JSON.stringify(result.events)).not.toContain("private-worker-marker");
});

test("an older dashboard response cannot overwrite a newer refresh", async ({ browser }) => {
  const context = await browser.newContext({ httpCredentials: operator });
  try {
    const page = await context.newPage();
    let first;
    const snapshot = (count) => ({
      storage: { ready: true, queued: 0, dropped: 0, errors: 0, retention_days: 30 },
      totals: { sessions: count },
    });
    await page.route("**/ops/data?**", async (route) => {
      if (!first) {
        first = route;
        return;
      }
      await route.fulfill({ json: snapshot(222) });
    });
    await page.goto("http://127.0.0.1:18764/ops");
    await expect.poll(() => Boolean(first)).toBe(true);
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(page.locator('#summary [data-metric="sessions"] strong')).toHaveText("222");
    const oldResponse = page.waitForResponse((r) => r.url().includes("/ops/data?"));
    await first.fulfill({ json: snapshot(111) });
    await oldResponse;
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    await expect(page.locator('#summary [data-metric="sessions"] strong')).toHaveText("222");
  } finally {
    await context.close();
  }
});

test("engine OOM outranks a misleading wrapper and failed files appear in the private dashboard", async ({
  browser,
  request,
}) => {
  const context = await browser.newContext({
    httpCredentials: operator,
    viewport: { width: 375, height: 900 },
  });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      const send = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (message, ...rest) {
        if (message?.type === "EXEC") {
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: "LOG",
                data: {
                  type: "stderr",
                  message:
                    "https://private.invalid/private.mp4?secret=marker worker sent an error! Aborted(OOM)",
                },
              },
            });
            this.onmessage?.({
              data: {
                id: message.id,
                type: "ERROR",
                data: "TypeError: Cannot read properties of undefined (reading 'startsWith')",
              },
            });
          });
          return;
        }
        return send.call(this, message, ...rest);
      };
    });
    const session = await open(page, request);
    await page.locator("#clips").setInputFiles(join(fixtures, "oversized.mp4"));
    await page.locator("#submit").click();
    await expect(page.locator("#phase-title")).toHaveText("Action needed");
    await expect
      .poll(async () =>
        (await data(request, session.reference)).events.some(
          (e) =>
            e.event === "client_failed" && e.file_index === 1 && e.data.engine_signal === "oom",
        ),
      )
      .toBe(true);
    await expect
      .poll(
        async () =>
          (await data(request, session.reference)).events.filter(
            (e) => e.event === "attempt_started",
          ).length,
      )
      .toBe(2);
    const result = await data(request, session.reference);
    const failure = result.events.find((e) => e.event === "client_failed");
    expect(failure.data).toMatchObject({
      error_code: "BROWSER_MEMORY",
      engine_signal: "oom",
      signal_source: "engine_log",
      exception_kind: "TypeError",
      decoder_mode: "auto",
      encoder_threads: 4,
      attempt: 2,
    });
    expect(
      result.events.filter((e) => e.event === "attempt_started").map((e) => e.data.attempt),
    ).toEqual([1, 2]);
    expect(result.events.find((e) => e.event === "retry").data).toMatchObject({
      retry_reason: "same_settings",
      attempt: 2,
      failed_attempt: 1,
    });
    const metadata = result.events.find((e) => e.data.pixel_format);
    expect(metadata.data).toMatchObject({ pixel_format: "yuv420p", bit_depth: 8 });
    expect(JSON.stringify(result)).not.toMatch(
      /private\.invalid|private\.mp4|secret=marker|startsWith|oversized\.mp4/,
    );
    const filtered = await (
      await request.get("/ops/data?tests=1&dimension=engine_signal&value=oom", { headers: auth })
    ).json();
    expect(filtered.sessions.some((s) => s.reference === session.reference)).toBe(true);
    await page.goto("/ops");
    await page.locator("#tests").check();
    await page.getByRole("tab", { name: "Sessions", exact: true }).click();
    await page.locator("#reference").fill(session.reference);
    await page.getByRole("button", { name: "Look up", exact: true }).click();
    await expect(page.locator("#session-files")).toContainText("320 × 240");
    await expect(page.locator("#session-attempts")).toContainText("Out of memory");
    await expect(page.locator("#session-attempts")).toContainText("TypeError");
    await expect(page.locator("#session-attempts")).toContainText("1 → 2");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    expect(
      await page
        .locator("#session-attempts")
        .evaluate((element) => element.scrollWidth > element.clientWidth),
    ).toBe(true);
    await page.screenshot({ path: "/tmp/compressor-evidence-mobile.png", fullPage: true });
    await page
      .locator("#session-attempts")
      .screenshot({ path: "/tmp/compressor-evidence-attempts.png" });
  } finally {
    await context.close();
  }
});

test("engine evidence resets between attempts and cannot turn a later network error into OOM", async ({
  page,
  request,
}) => {
  await open(page, request);
  const result = await page.evaluate(async () => {
    const { createDiagnostics, commandSettings, mediaDetails, engineSignal } =
      await import("/brand/diagnostics.js");
    const reporter = createDiagnostics("test", "PC-test", false);
    reporter.begin();
    reporter.attempt(1, 1);
    const args = [
      "-threads",
      "1",
      "-i",
      "private-file.mp4",
      "-c:v",
      "libx264",
      "-threads",
      "4",
      "-preset",
      "veryfast",
      "-b:v",
      "2000k",
      "output.mp4",
    ];
    reporter.configure(args, "multithreaded", "617df09cbdea3add");
    let first;
    try {
      await reporter.step(
        "encoding",
        1,
        async () => {
          reporter.log("Aborted(OOM) private");
          throw "TypeError: private";
        },
        "ENCODE_FAILED",
      );
    } catch (error) {
      first = { code: reporter.code(error), facts: reporter.failureContext(error) };
    }
    reporter.attempt(2, 1);
    let second;
    try {
      await reporter.step(
        "encoding",
        2,
        async () => {
          throw "generic private error";
        },
        "ENCODE_FAILED",
      );
    } catch (error) {
      second = { code: reporter.code(error), facts: reporter.failureContext(error) };
    }
    reporter.mark("upload");
    const network = reporter.code({ status: 0 });
    const media = mediaDetails(
      {
        profile: "private caption",
        pix_fmt: "p010le",
        color_transfer: "smpte2084",
        level: 153,
        avg_frame_rate: "30/1",
        r_frame_rate: "60/1",
        side_data_list: [{ rotation: -90 }],
      },
      { channels: 2, sample_rate: "48000" },
    );
    return {
      first,
      second,
      network,
      settings: commandSettings(args),
      media,
      metadataSignal: engineSignal("    title           : out of memory"),
      filenameSignal: engineSignal("Input #0 from 'OOM.mp4'"),
      http: reporter.failureContext({ status: 503 }),
    };
  });
  expect(result.first).toMatchObject({
    code: "BROWSER_MEMORY",
    facts: { engine_signal: "oom", decoder_mode: "fixed", decoder_threads: 1, encoder_threads: 4 },
  });
  expect(result.second.code).toBe("ENCODE_FAILED");
  expect(result.second.facts).not.toHaveProperty("engine_signal");
  expect(result.network).toBe("NETWORK");
  expect(result.metadataSignal).toBe("");
  expect(result.filenameSignal).toBe("");
  expect(result.http.http_status).toBe(503);
  expect(result.settings).toMatchObject({
    decoder_threads: 1,
    encoder_threads: 4,
    video_kbps: 2000,
  });
  expect(result.media).toMatchObject({
    video_profile: "other",
    pixel_format: "p010le",
    bit_depth: 10,
    color_transfer: "smpte2084",
    rotation_quarter_turns: 3,
    frame_rates_differ: true,
    audio_channels: 2,
    audio_sample_rate: 48000,
  });
  expect(JSON.stringify(result)).not.toMatch(/private|output\.mp4/);
});

test("progress checkpoints are throttled and expanded event batches stay below the request limit", async ({
  page,
  request,
}) => {
  await open(page, request);
  const result = await page.evaluate(async () => {
    const { createDiagnostics } = await import("/brand/diagnostics.js");
    const originalFetch = window.fetch,
      originalNow = performance.now.bind(performance),
      batches = [];
    let now = 100;
    window.fetch = (_url, options) => {
      batches.push(options.body);
      return Promise.resolve(new Response("{}"));
    };
    Object.defineProperty(performance, "now", { configurable: true, value: () => now });
    try {
      const reporter = createDiagnostics("test", "PC-test");
      reporter.begin();
      reporter.attempt(1, 1);
      await reporter.step(
        "encoding",
        1,
        async () => {
          for (let i = 0; i < 100; i++) {
            now += 100;
            reporter.progress(i / 100, i * 100000);
          }
          now += 15000;
          reporter.progress(0.9, 9000000);
          return 0;
        },
        "ENCODE_FAILED",
      );
      for (let i = 0; i < 40; i++)
        reporter.emit("stage_started", 1, { stage: "encoding", ignored: "x".repeat(1500) });
      for (let i = 0; i < 20; i++) reporter.flush();
      const events = batches.flatMap((body) => JSON.parse(body).events);
      return { sizes: batches.map((body) => new TextEncoder().encode(body).length), events };
    } finally {
      window.fetch = originalFetch;
      Object.defineProperty(performance, "now", { configurable: true, value: originalNow });
    }
  });
  expect(result.events.filter((e) => e.event === "processing_progress")).toHaveLength(1);
  // A later regressing sample cannot erase the furthest observed progress.
  expect(result.events.find((e) => e.event === "processing_progress").data).toMatchObject({
    last_media_seconds: 9.9,
    last_progress_percent: 99,
    progress_idle_seconds: 15,
  });
  expect(result.sizes.every((size) => size < 16384)).toBe(true);
  expect(result.events.every((e, index) => e.data.client_sequence === index + 1)).toBe(true);
  expect(result.events.filter((e) => e.data.ignored)).toHaveLength(40);
});

test("stronger exception evidence overrides earlier codec warnings and retries clear progress", async ({
  page,
  request,
}) => {
  await open(page, request);
  const result = await page.evaluate(async () => {
    const { createDiagnostics, mediaDetails } = await import("/brand/diagnostics.js");
    const reporter = createDiagnostics("test", "PC-test", false);
    reporter.begin();
    reporter.attempt(1, 1);
    let failure;
    try {
      await reporter.step(
        "encoding",
        1,
        async () => {
          reporter.progress(0.5, 5000000);
          reporter.log("unsupported codec");
          throw "RuntimeError: Aborted(OOM)";
        },
        "ENCODE_FAILED",
      );
    } catch (error) {
      failure = { code: reporter.code(error), ...reporter.failureContext(error) };
    }
    reporter.attempt(1, 2);
    const next = reporter.failureContext(new Error("new failure"));
    reporter.log("RuntimeError: memory access out of bounds");
    reporter.log("invalid data found when processing input");
    return {
      failure,
      next,
      trap: reporter.failureContext(new Error("wrapper")),
      missing: mediaDetails({ level: null }, { channels: null, sample_rate: "" }),
    };
  });
  expect(result.failure).toMatchObject({
    code: "BROWSER_MEMORY",
    engine_signal: "oom",
    signal_source: "exception",
    last_media_seconds: 5,
  });
  expect(result.next).not.toHaveProperty("last_media_seconds");
  expect(result.next).not.toHaveProperty("progress_idle_seconds");
  expect(result.trap.engine_signal).toBe("wasm_bounds");
  for (const field of ["video_level", "audio_channels", "audio_sample_rate"])
    expect(result.missing).not.toHaveProperty(field);
});

test("file summaries keep runs separate and prefer newer browser facts and relay receipts", async ({
  browser,
}) => {
  const context = await browser.newContext({ httpCredentials: operator });
  try {
    const page = await context.newPage();
    const event = (run, event, source, data) => ({
      run_id: run,
      file_index: 1,
      event,
      source,
      data,
    });
    await page.route("**/ops/data?**", (route) =>
      route.fulfill({
        json: {
          storage: { ready: true },
          events: [
            event("aaaaaaaa", "file_ready", "browser", {
              client_sequence: 20,
              input_width: 1280,
              input_height: 720,
              output_bytes: 2000000,
            }),
            event("aaaaaaaa", "file_received", "server", { output_bytes: 1900000 }),
            event("aaaaaaaa", "stage_finished", "browser", {
              client_sequence: 10,
              input_width: 640,
              input_height: 360,
              output_bytes: 999,
            }),
            event("bbbbbbbb", "stage_finished", "browser", {
              client_sequence: 1,
              input_width: 1920,
              input_height: 1080,
            }),
          ],
        },
      }),
    );
    await page.goto("/ops");
    await expect(page.locator("#status")).toContainText("Updated");
    await page.getByRole("tab", { name: "Sessions", exact: true }).click();
    await page.locator("#reference").fill("PC-0123456789AB");
    await page.getByRole("button", { name: "Look up", exact: true }).click();
    const rows = page.locator("#session-files tbody tr");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("1280 × 720");
    await expect(rows.nth(0)).toContainText("1.8 MiB");
    await expect(rows.nth(0)).not.toContainText("640 × 360");
    await expect(rows.nth(1)).toContainText("1920 × 1080");
  } finally {
    await context.close();
  }
});

test("failure reporting retries a temporary outage and retains file evidence without the event stream", async ({
  page,
  request,
}) => {
  let reports = 0;
  await page.route("**/failure", async (route) => {
    if (++reports === 1)
      return route.fulfill({ status: 503, json: { error: "temporary test outage" } });
    return route.continue();
  });
  await page.route("**/events", (route) => route.abort());
  await page.addInitScript(() => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...rest) {
      if (message?.type === "EXEC") {
        queueMicrotask(() => {
          this.onmessage?.({
            data: {
              type: "LOG",
              data: { type: "stderr", message: "Aborted(OOM) private-engine-marker" },
            },
          });
          this.onmessage?.({
            data: { id: message.id, type: "ERROR", data: "TypeError: private-engine-marker" },
          });
        });
        return;
      }
      return send.call(this, message, ...rest);
    };
  });
  const session = await open(page, request);
  await page.locator("#clips").setInputFiles(join(fixtures, "oversized.mp4"));
  await page.locator("#submit").click();
  await expect(page.locator("#page-heading")).toHaveText("Compression failed");
  await expect(page.locator("#message")).toContainText("could not allocate enough memory");
  await expect(page.locator("#message")).toContainText("Video 1:");
  await expect(page.locator("#message")).toBeFocused();
  await expect(page.locator("#message")).toContainText(session.reference);
  await expect
    .poll(async () =>
      (await data(request, session.reference)).events.some(
        (event) => event.event === "client_failed",
      ),
    )
    .toBe(true);
  const result = await data(request, session.reference),
    failures = result.events.filter((event) => event.event === "client_failed");
  expect(reports).toBe(2);
  expect(failures).toHaveLength(1);
  expect(failures[0]).toMatchObject({
    file_index: 1,
    data: {
      error_code: "BROWSER_MEMORY",
      engine_signal: "oom",
      input_bytes: 1200000,
      input_width: 320,
      input_height: 240,
      pixel_format: "yuv420p",
      video_codec: "h264",
      audio_codec: "none",
      exception_kind: "TypeError",
      browser: "Chrome",
      device: "desktop",
    },
  });
  expect(JSON.stringify(result)).not.toMatch(/private-engine-marker|oversized\.mp4/);
});

test("dashboard explains known and unknown failures and exposes the 90-day history window", async ({
  browser,
}) => {
  const context = await browser.newContext({
    httpCredentials: operator,
    viewport: { width: 375, height: 900 },
  });
  try {
    const page = await context.newPage();
    let days;
    await page.route("**/ops/data?**", (route) => {
      days = new URL(route.request().url()).searchParams.get("days");
      return route.fulfill({
        json: {
          storage: { ready: true, retention_days: 90 },
          sessions: [
            {
              reference: "PC-111111111111",
              status: "client_failed",
              failure_data: { error_code: "BROWSER_MEMORY" },
            },
            {
              reference: "PC-222222222222",
              status: "client_failed",
              failure_data: { error_code: "UNKNOWN" },
            },
          ],
          events: [
            {
              event: "client_failed",
              source: "browser",
              run_id: "aaaa",
              file_index: 1,
              data: { stage: "encoding", error_code: "BROWSER_MEMORY" },
            },
          ],
        },
      });
    });
    await page.goto("/ops");
    await expect(page.locator("#status")).toContainText("Updated");
    await expect(page.locator("#retention-note")).toContainText("90 days");
    await page.getByLabel("90 days").check();
    await expect.poll(() => days).toBe("90");
    await page.getByRole("tab", { name: "Sessions", exact: true }).click();
    await expect(page.locator("#sessions")).toContainText("could not allocate enough memory");
    await expect(page.locator("#sessions")).toContainText("cause was not captured");
    await page.getByRole("button", { name: "PC-111111111111", exact: true }).click();
    await expect(page.locator("#events summary")).toContainText("Encoding failed");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  } finally {
    await context.close();
  }
});

test("explicit unsupported-codec evidence gets a specific user-facing explanation", async ({
  page,
  request,
}) => {
  await page.addInitScript(() => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...rest) {
      if (message?.type === "EXEC") {
        queueMicrotask(() => {
          for (const line of [
            "Invalid data found when processing input",
            "Decoder (codec av1) not found for input stream #0:0",
          ])
            this.onmessage?.({ data: { type: "LOG", data: { type: "stderr", message: line } } });
          this.onmessage?.({
            data: { id: message.id, type: "ERROR", data: "TypeError: generic wrapper" },
          });
        });
        return;
      }
      return send.call(this, message, ...rest);
    };
  });
  const session = await open(page, request);
  await page.locator("#clips").setInputFiles(join(fixtures, "oversized.mp4"));
  await page.locator("#submit").click();
  await expect(page.locator("#message")).toContainText("codec is not supported");
  await expect(page.locator("#message")).toContainText("H.264 MP4 with AAC audio");
  await expect
    .poll(async () =>
      (await data(request, session.reference)).events.some(
        (event) => event.data.error_code === "UNSUPPORTED_CODEC",
      ),
    )
    .toBe(true);
});

test("overview trend and growth tables follow the selected window", async ({ browser }) => {
  const context = await browser.newContext({ httpCredentials: operator });
  try {
    const page = await context.newPage();
    const now = Math.floor(Date.now() / 1000);
    const day = Math.floor(now / 86400) * 86400;
    const old = new Date((day - 60 * 86400) * 1000).toISOString().slice(0, 10);
    await page.route("**/ops/data?**", (route) =>
      route.fulfill({
        json: {
          storage: { ready: true, retention_days: 90 },
          window: { days: 90, start: now - 90 * 86400, end: now },
          funnel: {
            bucket_seconds: 86400,
            outcomes: { delivered: 5, failed: 2 },
            trend: [
              { start: day - 60 * 86400, sessions: 4, delivered: 3, failed: 1 },
              { start: day, sessions: 3, delivered: 2, failed: 1 },
            ],
          },
          activity: [{ day: old, event: "created", count: 4 }],
          growth: {
            installs: 1,
            removals: 3,
            likely_reconnect_removals: 2,
            net_change: 0,
            daily: [
              {
                day: old,
                installs: 1,
                removals: 3,
                likely_reconnect_removals: 2,
                connected_servers: 9,
              },
            ],
            events: [],
          },
        },
      }),
    );
    await page.goto("/ops");
    await page.getByLabel("90 days").check();
    await expect(page.locator("#trend svg .bar-delivered")).toHaveCount(2);
    await expect(page.locator("#trend svg .bar-failed")).toHaveCount(2);
    await expect(page.locator("#trend svg")).toHaveAttribute("role", "img");
    await expect(page.locator("#trend-table tbody tr")).toHaveCount(2);
    await page.getByRole("tab", { name: "Growth", exact: true }).click();
    await expect(page.locator("#growth-table")).toContainText(old);
    await expect(page.locator("#growth-table")).toContainText("3 (2 likely reconnect)");
    await expect(page.locator('#adoption [data-metric="removals"] strong')).toHaveText("1");
  } finally {
    await context.close();
  }
});

test("usage tab ranks named servers and users", async ({ browser }) => {
  // Credentials up front: a challenge counts against the failed-sign-in limit.
  const context = await browser.newContext({ extraHTTPHeaders: auth });
  try {
    const page = await context.newPage();
    const now = Math.floor(Date.now() / 1000);
    const row = { sessions: 4, delivered: 3, files: 5, active_days: 2, last_used: now - 7200 };
    await page.route("**/ops/data?**", (route) =>
      route.fulfill({
        json: {
          storage: { ready: true, retention_days: 90 },
          window: { days: 7, start: now - 7 * 86400, end: now },
          totals: { servers: 2, users: 3 },
          usage: {
            servers: [
              { ...row, key: "a".repeat(32), name: "Busy Server", discord_id: "10", users: 2 },
            ],
            users: [
              {
                ...row,
                key: "b".repeat(32),
                name: "regular",
                discord_id: "1",
                servers: 1,
                latest_server: "Busy Server",
                latest_reference: "PC-0123456789AB",
              },
              {
                ...row,
                delivered: 1,
                key: "c".repeat(32),
                name: null,
                discord_id: null,
                servers: 1,
              },
            ],
          },
        },
      }),
    );
    await page.goto("/ops");
    await page.getByRole("tab", { name: "Usage", exact: true }).click();
    const servers = page.locator("#usage-servers");
    await expect(servers).toContainText("Busy Server");
    await expect(servers).toContainText("ID 10");
    await expect(servers).toContainText("3 of 4 sessions");
    await expect(servers).toContainText("2.0 hours ago");
    const users = page.locator("#usage-users");
    await expect(users.locator("tbody tr")).toHaveCount(2);
    await expect(users.locator("tbody tr").first()).toContainText("regular");
    await expect(users.locator("tbody tr").first()).toContainText("Busy Server");
    await expect(users.locator("tbody tr").nth(1)).toContainText("User cccccccc");
    await expect(users.locator("tbody tr").nth(1)).toContainText("Name not recorded yet");
    await expect(page.locator("#usage-summary")).toContainText("3");
    await users.getByRole("button", { name: "PC-0123456789AB" }).click();
    await expect(page.locator("#panel-sessions")).toBeVisible();
    await expect(page.locator("#reference")).toHaveValue("PC-0123456789AB");
  } finally {
    await context.close();
  }
});

test("failure groups open a reference timeline and the summary copies as text", async ({
  browser,
}) => {
  const context = await browser.newContext({ httpCredentials: operator });
  try {
    const page = await context.newPage();
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const requests = [];
    await page.route("**/ops/data?**", (route) => {
      const params = new URL(route.request().url()).searchParams;
      requests.push(params.get("reference"));
      const reference = params.get("reference");
      return route.fulfill({
        json: {
          schema_version: 1,
          storage: { ready: true },
          summary: "# Professor Compressor operations summary\n",
          anomalies: [
            { severity: "warning", code: "failure_rate_spike", message: "Failure rate spiked." },
          ],
          failures: {
            sessions: 2,
            group_count: 1,
            groups: [
              {
                error_code: "BROWSER_MEMORY",
                stage: "encoding",
                sessions: 2,
                reports: 2,
                recovered: 0,
                share_percent: 100,
                last_seen: Date.now() / 1000,
                browsers: { Safari: 2 },
                devices: { mobile: 2 },
                references: ["PC-AAAAAAAAAAAA"],
              },
            ],
          },
          ...(reference
            ? {
                lookup: {
                  reference,
                  found: true,
                  session: { reference, status: "client_failed", failure_data: {} },
                  events: [
                    {
                      event: "client_failed",
                      source: "browser",
                      run_id: "aaaa",
                      file_index: 1,
                      data: { stage: "encoding", error_code: "BROWSER_MEMORY" },
                    },
                  ],
                },
              }
            : {}),
        },
      });
    });
    await page.goto("/ops");
    await expect(page.locator("#anomalies")).toContainText("Failure rate spiked.");
    await page.getByRole("button", { name: "Copy summary" }).click();
    await expect(page.locator("#status")).toContainText("Summary copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
      "operations summary",
    );
    await page.getByRole("tab", { name: "Failures", exact: true }).click();
    await expect(page.locator("#failure-groups")).toContainText("Safari 2");
    await page.getByRole("button", { name: "PC-AAAAAAAAAAAA" }).last().click();
    await expect(page.locator("#panel-sessions")).toBeVisible();
    await expect(page.locator("#events summary")).toContainText("Encoding failed");
    expect(requests).toContain("PC-AAAAAAAAAAAA");
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Export session JSON" }).click();
    expect((await download).suggestedFilename()).toBe("professor-session-PC-AAAAAAAAAAAA.json");
    const before = requests.length;
    await page.locator("#reference").fill("PC-NOT-VALID");
    await page.getByRole("button", { name: "Look up", exact: true }).click();
    await expect(page.locator("#lookup-status")).toContainText("Enter a reference like");
    expect(requests.length).toBe(before);
  } finally {
    await context.close();
  }
});

for (const scheme of ["dark", "light"]) {
  for (const width of [360, 1280]) {
    test(`dashboard fits ${width}px in the ${scheme} theme`, async ({ browser }) => {
      const context = await browser.newContext({
        // Send credentials up front: each challenge counts against the
        // dashboard's failed-sign-in limit.
        extraHTTPHeaders: auth,
        viewport: { width, height: 800 },
        colorScheme: scheme,
      });
      try {
        const page = await context.newPage();
        await page.goto("/ops");
        await expect(page.locator("#status")).toContainText("Updated");
        const background = await page.evaluate(
          () => getComputedStyle(document.body).backgroundColor,
        );
        expect(background).toBe(scheme === "dark" ? "rgb(14, 17, 32)" : "rgb(245, 246, 251)");
        await expect(
          page.getByRole("banner").getByRole("button", { name: "Theme: System" }),
        ).toBeVisible();
        for (const tab of [
          "Overview",
          "Failures",
          "Performance",
          "Growth",
          "Usage",
          "Sessions",
          "System",
        ]) {
          await page.getByRole("tab", { name: tab, exact: true }).click();
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
            tab,
          ).toBe(true);
        }
        await page.getByRole("tab", { name: "Overview", exact: true }).focus();
        await page.keyboard.press("ArrowRight");
        await expect(page.getByRole("tab", { name: "Failures", exact: true })).toBeFocused();
        await expect(page.locator("#panel-failures")).toBeVisible();
      } finally {
        await context.close();
      }
    });
  }
}

for (const kind of ["error", "messageerror"]) {
  test(`worker ${kind} rejects encoding and displays a useful failure`, async ({
    page,
    request,
  }) => {
    await page.addInitScript((kind) => {
      const send = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (message, ...rest) {
        if (message?.type === "EXEC") {
          queueMicrotask(() =>
            this.dispatchEvent(
              kind === "error"
                ? new ErrorEvent("error", { message: "private-worker-details", cancelable: true })
                : new MessageEvent("messageerror"),
            ),
          );
          return;
        }
        return send.call(this, message, ...rest);
      };
    }, kind);
    const session = await open(page, request);
    await page.locator("#clips").setInputFiles(join(fixtures, "oversized.mp4"));
    await page.locator("#submit").click();
    await expect(page.locator("#page-heading")).toHaveText("Compression failed");
    await expect(page.locator("#message")).toContainText(
      kind === "error" ? "background worker crashed" : "could not communicate",
    );
    await expect(page.locator("#message")).toContainText(session.reference);
    const code = kind === "error" ? "WORKER_CRASH" : "WORKER_MESSAGE_ERROR";
    await expect
      .poll(async () =>
        (await data(request, session.reference)).events.some((e) => e.data.error_code === code),
      )
      .toBe(true);
    expect(JSON.stringify(await data(request, session.reference))).not.toContain(
      "private-worker-details",
    );
  });
}

test("stall warning is nonfatal, recovers with progress, and cleans up on completion", async ({
  page,
}) => {
  await page.goto("/");
  await page.clock.install();
  await page.evaluate(async () => {
    const { createDiagnostics } = await import("/brand/diagnostics.js");
    window.stallChanges = [];
    window.reporter = createDiagnostics("test", "test", false, (value) =>
      window.stallChanges.push(value),
    );
    window.reporter.begin();
    window.encodingDone = false;
    window.operation = window.reporter
      .step(
        "encoding",
        1,
        () => new Promise((resolve) => (window.finishEncoding = resolve)),
        "ENCODE_FAILED",
      )
      .then(() => (window.encodingDone = true));
  });
  await page.clock.runFor(125000);
  expect(await page.evaluate(() => ({ changes: stallChanges, done: encodingDone }))).toEqual({
    changes: [true],
    done: false,
  });
  await page.evaluate(() => reporter.progress(0.2, 1000000));
  await page.clock.runFor(5000);
  expect(await page.evaluate(() => stallChanges)).toEqual([true, false]);
  await page.evaluate(async () => {
    finishEncoding(0);
    await operation;
  });
  await page.clock.runFor(130000);
  expect(await page.evaluate(() => stallChanges)).toEqual([true, false]);
});

test("one worker crash recovers on the bounded retry without duplicate delivery", async ({
  page,
  request,
}) => {
  await page.addInitScript(() => {
    let crashed = false;
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...rest) {
      if (message?.type === "EXEC" && !crashed) {
        crashed = true;
        queueMicrotask(() => this.dispatchEvent(new ErrorEvent("error", { cancelable: true })));
        return;
      }
      return send.call(this, message, ...rest);
    };
  });
  const session = await open(page, request);
  await page.locator("#clips").setInputFiles(join(fixtures, "oversized.mp4"));
  await page.locator("#submit").click();
  await expect(page.locator("#page-heading")).toHaveText("Delivered to Discord");
  await expect
    .poll(async () =>
      (await data(request, session.reference)).events.some((e) => e.event === "delivered"),
    )
    .toBe(true);
  const result = await data(request, session.reference);
  expect(result.events.filter((e) => e.event === "delivered")).toHaveLength(1);
  await expect
    .poll(async () =>
      (await data(request, session.reference)).events
        .filter((e) => e.event === "retry")
        .map((e) => e.data.error_code),
    )
    .toContain("WORKER_CRASH");
});

test("worker transport rejects all pending requests on send failure and ignores late replies", async ({
  page,
}) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { EncoderClient } = await import("/brand/encoder-client.js");
    const Original = window.Worker;
    let fake;
    class FakeWorker {
      constructor() {
        fake = this;
        this.messages = [];
      }
      addEventListener() {}
      postMessage(message) {
        this.messages.push(message);
        if (this.broken) throw new Error("private-clone-error");
      }
      terminate() {
        this.stopped = true;
      }
    }
    window.Worker = FakeWorker;
    try {
      const client = new EncoderClient("/unused");
      const load = client.load({});
      fake.onmessage({ data: { id: fake.messages[0].id, type: "LOAD", data: true } });
      await load;
      const late = fake.onmessage;
      const first = client.exec([]).catch((e) => e.diagnosticCode);
      fake.broken = true;
      const second = client.readFile("private.mp4").catch((e) => e.diagnosticCode);
      const errors = await Promise.all([first, second]);
      late({ data: { id: 2, type: "EXEC", data: 0 } });
      return { errors, loaded: client.loaded, pending: client.pending.size, stopped: fake.stopped };
    } finally {
      window.Worker = Original;
    }
  });
  expect(result).toEqual({
    errors: ["WORKER_MESSAGE_ERROR", "WORKER_MESSAGE_ERROR"],
    loaded: false,
    pending: 0,
    stopped: true,
  });
});

test("regressing and invalid progress cannot suppress a stall warning", async ({ page }) => {
  await page.goto("/");
  await page.clock.install();
  await page.evaluate(async () => {
    const { createDiagnostics } = await import("/brand/diagnostics.js");
    window.stalls = [];
    window.reporter = createDiagnostics("test", "test", false, (value) => stalls.push(value));
    reporter.begin();
    window.operation = reporter.step(
      "encoding",
      1,
      () => new Promise((resolve) => (window.done = resolve)),
      "ENCODE_FAILED",
    );
    reporter.progress(2, 2000000);
  });
  for (let i = 0; i < 3; i++) {
    await page.clock.runFor(40000);
    await page.evaluate(() => {
      reporter.progress(0.1, 1000000);
      reporter.progress(2, 2000000);
      reporter.progress(NaN, -1);
    });
  }
  await page.clock.runFor(5000);
  expect(await page.evaluate(() => stalls)).toEqual([true]);
  expect(await page.evaluate(() => reporter.failureContext({}))).toMatchObject({
    last_media_seconds: 2,
    last_progress_percent: 100,
  });
  await page.evaluate(async () => {
    done(0);
    await operation;
  });
  expect(await page.evaluate(() => stalls)).toEqual([true, false]);
});

test("malformed worker replies fail safely and cancellation permits a clean reload", async ({
  page,
}) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { EncoderClient } = await import("/brand/encoder-client.js");
    const Original = window.Worker;
    let worker;
    window.Worker = class {
      constructor() {
        worker = this;
      }
      addEventListener() {}
      postMessage(message) {
        this.last = message;
      }
      terminate() {
        this.stopped = true;
      }
    };
    try {
      const failures = [];
      for (const reply of [
        null,
        {},
        { id: 999, type: "LOAD", data: true },
        { id: 1, type: "UNEXPECTED", data: true },
      ]) {
        const client = new EncoderClient("/unused");
        const pending = client.load({}).catch((e) => e.diagnosticCode);
        worker.onmessage({ data: reply });
        failures.push({
          code: await pending,
          pending: client.pending.size,
          stopped: worker.stopped,
        });
      }
      const client = new EncoderClient("/unused");
      const pending = client.load({}).catch((e) => e.name);
      const late = worker.onmessage;
      client.terminate();
      const cancellation = await pending;
      const reloaded = client.load({});
      late({ data: { id: 1, type: "LOAD", data: true } });
      const pendingAfterLate = client.pending.size;
      worker.onmessage({ data: { id: worker.last.id, type: "LOAD", data: true } });
      await reloaded;
      return { failures, cancellation, pendingAfterLate, loaded: client.loaded };
    } finally {
      window.Worker = Original;
    }
  });
  expect(result).toEqual({
    failures: Array(4).fill({ code: "WORKER_MESSAGE_ERROR", pending: 0, stopped: true }),
    cancellation: "AbortError",
    pendingAfterLate: 1,
    loaded: true,
  });
});
