// Helpers and limits shared by the compressor's browser modules.
// Pure values and functions only: no DOM access, network, or import-time side effects.

const GIB = 1024 ** 3;

// Hard caps for local input copies. Available browser storage can lower them further.
export const INPUT_FILE_LIMIT = GIB;
export const INPUT_BATCH_LIMIT = 4 * GIB;

// HTTP statuses that are retried. The two lists differ on purpose.
// The fallback failure report retries only transient relay/server errors.
export const FAILURE_REPORT_RETRY_STATUSES = [408, 500, 502, 503, 504];
// Delivery also retries a lost connection (0) and rate limiting (429). A 502 is
// retried separately, and only when it is not a Discord delivery rejection.
export const UPLOAD_RETRY_STATUSES = [0, 408, 429, 500, 503, 504];

export function bytesToGiB(bytes) {
  return bytes / GIB;
}

// An Error carrying the diagnostic code used for user messages and telemetry.
export function codedError(message, code) {
  const error = new Error(message);
  error.diagnosticCode = code;
  return error;
}

// The worker can reject with a primitive even when diagnostics cannot load.
export function processingError(value) {
  return value && typeof value === "object"
    ? value
    : new Error(typeof value === "string" ? value : "The video engine stopped unexpectedly.");
}

export function readableSize(bytes) {
  if (bytes < 1024 * 1024) return Math.max(1, Math.round(bytes / 1024)) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

// Display category of a per-file status label. It only selects the card's icon
// and colours; the label itself is always shown as text.
const FINISHED_FILE_STATUSES = [
  "Delivered",
  "Compressed",
  "Already fits",
  "Converted without re-encoding",
  "Converted to MP4",
  "Sent to relay",
];
export function fileStatusKind(status) {
  if (status === "Ready") return "ready";
  if (status === "Preparing local copy…") return "preparing";
  if (status === "Needs attention") return "attention";
  if (status === "Cancelled" || status === "Session expired") return "stopped";
  if (FINISHED_FILE_STATUSES.includes(status)) return "done";
  return "working";
}

export function readableTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "--:--";
  const rounded = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(rounded / 60);
  return minutes + ":" + String(rounded % 60).padStart(2, "0");
}

// Synchronous channel from the processing modules to the page view. Each event
// type has one handler; it runs inside emit(), so ordering and exceptions are
// exactly those of a direct call.
export function createEmitter() {
  const handlers = new Map();
  return {
    on(type, handler) {
      handlers.set(type, handler);
    },
    emit(type, ...args) {
      return handlers.get(type)?.(...args);
    },
  };
}

// 32 lowercase hex characters from 16 random bytes. Throws if crypto is unavailable.
export function randomHex() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// Picture and sound budgets, in kbps. Standard output is up to 720p at 30 fps;
// a clip too long for that can still be sent at 240p and 15 fps once the user
// confirms the reduced quality.
export const OUTPUT_TARGET_RATIO = 0.97;
const STANDARD = { audioKbps: 96, minVideoKbps: 100 };
const REDUCED = { audioKbps: 32, minVideoKbps: 40 };
// Below this, standard output is expected to look clearly low quality.
export const LOW_QUALITY_VIDEO_KBPS = 300;

// Plan one clip's encode. mode is "standard", "low" (confirm first), "reduced"
// (240p; confirm first) or "too_long" (cannot be sent even at 240p).
export function qualityPlan(targetBytes, durationSeconds, hasAudio = true) {
  const totalKbps = (targetBytes * 8 * OUTPUT_TARGET_RATIO) / durationSeconds / 1000;
  for (const [settings, mode] of [
    [STANDARD, null],
    [REDUCED, "reduced"],
  ]) {
    const audioKbps = hasAudio ? settings.audioKbps : 0;
    const videoKbps = Math.floor(totalKbps - audioKbps);
    if (videoKbps >= settings.minVideoKbps)
      return {
        mode: mode || (videoKbps < LOW_QUALITY_VIDEO_KBPS ? "low" : "standard"),
        videoKbps,
        audioKbps,
        minVideoKbps: settings.minVideoKbps,
      };
  }
  return {
    mode: "too_long",
    videoKbps: 0,
    audioKbps: hasAudio ? REDUCED.audioKbps : 0,
    minVideoKbps: REDUCED.minVideoKbps,
  };
}

// A clip's length from the browser's own media parser, without copying the
// file. Resolves null when the browser cannot read it (some MKV or AVI files).
export function readDuration(file, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let video;
    let url = "";
    let timer = 0;
    let done = false;
    const finish = (value) => {
      // Clearing the source below can fire "error"; settle only once.
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (video) {
        video.removeAttribute("src");
        video.load();
      }
      if (url) URL.revokeObjectURL(url);
      resolve(Number.isFinite(value) && value > 0 ? value : null);
    };
    try {
      video = document.createElement("video");
      video.preload = "metadata";
      video.muted = true;
      video.addEventListener("loadedmetadata", () => finish(video.duration), { once: true });
      video.addEventListener("error", () => finish(null), { once: true });
      timer = setTimeout(() => finish(null), timeoutMs);
      url = URL.createObjectURL(file);
      video.src = url;
    } catch (_) {
      finish(null);
    }
  });
}
