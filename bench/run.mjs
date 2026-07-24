/*
 * FROZEN runner — drives a real browser (Chromium-for-Testing, Metal-backed
 * WebGPU) against the benchmark harness and prints the ===METRICS=== block.
 *
 * Requires a Vite dev server at http://127.0.0.1:5173 (npm run dev).
 *
 *   node bench/run.mjs            # one timed run, prints metrics
 *   node bench/run.mjs --capture  # rewrite bench/reference.json from current code
 *
 * Optional: BENCH_TOLERANCE env overrides the captured tolerance.
 *           BENCH_HEADED=1 opens a visible window (debugging only).
 */
import { chromium } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const capture = process.argv.includes("--capture");
const BASE = process.env.BENCH_URL || "http://127.0.0.1:5173";
const url = `${BASE}/bench/harness.html${capture ? "?capture=1" : ""}`;

// WebGPU in Chromium-for-Testing needs the WebGPU feature flag to be the single
// effective --enable-features value; Playwright's default
// `--enable-features=CDPScreenshotNewSurface` collides with it, so drop that
// default and merge the values ourselves. --use-angle=metal selects the real GPU.
//
// `channel: "chromium"` + headless selects Chrome's *new* headless mode, which
// (unlike the default `chrome-headless-shell`) keeps the GPU process and so
// still reports a real adapter: vendor "apple", architecture "metal-3". Verified
// against the headed runner on the same workload: 892.8 ms vs 894 ms, gate PASS
// at relerr 5e-6 — same measurement, no window stealing the user's focus.
const browser = await chromium.launch({
    headless: !process.env.BENCH_HEADED,
    channel: "chromium",
    ignoreDefaultArgs: ["--enable-features=CDPScreenshotNewSurface"],
    args: [
        "--enable-unsafe-webgpu",
        "--enable-features=WebGPU,CDPScreenshotNewSurface",
        "--use-angle=metal",
        "--ignore-gpu-blocklist",
    ],
});

let exitCode = 0;
try {
    const page = await browser.newPage();
    page.on("console", (msg) => {
        const t = msg.text();
        if (t.includes("WebGPU error") || t.includes("uncaught")) console.error("[page]", t);
    });
    page.on("pageerror", (e) => console.error("[pageerror]", e.message));

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForFunction(() => window.__benchDone === true, null, { timeout: 120_000 });

    const metrics = await page.locator("#metrics").textContent();
    console.log(metrics);

    const correctness = (metrics.match(/correctness:\s*(\S+)/) || [])[1];

    if (capture) {
        const sigData = await page.evaluate(() => window.__benchSignature);
        if (!sigData) throw new Error("no __benchSignature exposed");
        const tolerance = process.env.BENCH_TOLERANCE ? Number(process.env.BENCH_TOLERANCE) : 0.02;
        const out = {
            sig: sigData.sig.map((v) => Number(v.toFixed(8))),
            samples: sigData.samples,
            waves: sigData.waves,
            G: sigData.G,
            scene: sigData.scene,
            tolerance,
            note: "golden image signature captured from baseline; tolerance calibrated from self-variance",
        };
        writeFileSync(join(__dirname, "reference.json"), JSON.stringify(out, null, 2) + "\n");
        console.error(`[run] wrote bench/reference.json (tolerance=${tolerance})`);
    } else if (correctness === "FAIL") {
        exitCode = 2;
    }
} catch (e) {
    console.error("[run] error:", e.message || e);
    exitCode = 1;
} finally {
    await browser.close();
}
process.exit(exitCode);
