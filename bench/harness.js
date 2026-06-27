/*
 * FROZEN BENCHMARK HARNESS — do not edit during optimization.
 *
 * Measures trace throughput of the WebGPU backend on a fixed workload and checks
 * that the rendered image still matches the golden reference. Computes the metric
 * and the correctness gate itself; the renderer never reports its own score.
 *
 * Output: an ===METRICS===…===END=== block in #metrics (and console), plus
 * window.__benchDone / window.__benchSignature for the Playwright runner.
 */
import { makeWebGPUBackend } from "../src/backend/webgpu.js";
import "../src/spectrum.js";
import "../src/gasspectra.js";
import "../src/tantalum-core.js";

// ---- Fixed fixtures (the contract; identical every run) --------------------
const SCENE = "scene6"; // bbox + spheres (dielectric/mirror) + diffuse + lines
const WIDTH = 512;
const HEIGHT = 288;
const WAVES = 24; // complete light-transport waves per timed trial
const TRIALS = 11;
const WARMUP = 3; // dropped before taking the median
const SEED = 0x1234abcd;

const statusEl = document.getElementById("status");
const metricsEl = document.getElementById("metrics");
const params = new URLSearchParams(location.search);
const captureMode = params.has("capture");

function setStatus(s) {
    statusEl.textContent = s;
}

// Deterministic PRNG so initial ray seeds (and the whole RNG sequence) are fixed.
function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function median(xs) {
    const s = [...xs].sort((a, b) => a - b);
    const n = s.length;
    return n % 2 ? s[(n - 1) / 2] : 0.5 * (s[n / 2 - 1] + s[n / 2]);
}

function emit(obj) {
    const order = [
        "objective",
        "correctness",
        "backend",
        "adapter",
        "scene",
        "resolution",
        "waves",
        "median_ms",
        "min_ms",
        "max_ms",
        "std_ms",
        "trials_ms",
        "relerr",
        "tolerance",
        "invariants",
        "gpu_error",
        "nonzero_cells",
        "samples",
        "compute_dispatches",
        "draw_calls",
        "submits",
        "note",
    ];
    const lines = ["===METRICS==="];
    for (const k of order) if (k in obj) lines.push(`${k}: ${obj[k]}`);
    lines.push("===END===");
    const text = lines.join("\n");
    metricsEl.textContent = text;
    console.log(text);
    window.__benchDone = true;
}

function fail(note) {
    emit({ objective: "NA", correctness: "FAIL", backend: "webgpu", note });
}

async function main() {
    if (!("gpu" in navigator)) return fail("no navigator.gpu");
    let adapter;
    try {
        adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    } catch (e) {
        return fail("requestAdapter threw: " + e);
    }
    if (!adapter) return fail("no adapter");
    const REQUIRED = ["float32-blendable", "float32-filterable"];
    if (!REQUIRED.every((f) => adapter.features.has(f))) return fail("missing required features");
    const requiredFeatures = [...REQUIRED];
    if (adapter.features.has("timestamp-query")) requiredFeatures.push("timestamp-query");

    const device = await adapter.requestDevice({ requiredFeatures });
    window.__benchGpuError = false;
    device.addEventListener?.("uncapturederror", (e) => {
        window.__benchGpuError = true;
        console.error("WebGPU error:", e.error?.message);
    });
    device.lost?.then((info) => {
        if (info.reason !== "destroyed") window.__benchGpuError = true;
    });
    const adapterDesc = (adapter.info && (adapter.info.description || adapter.info.architecture)) || "unknown";

    const canvas = document.getElementById("view");
    canvas.width = WIDTH;
    canvas.height = HEIGHT;

    setStatus("creating backend…");
    const backend = await makeWebGPUBackend(canvas, device, adapter);

    // Seed RNG BEFORE building the renderer so createRayState seeds are fixed.
    const seeded = mulberry32(SEED);
    const origRandom = Math.random;
    Math.random = seeded;

    const renderer = new window.tcore.Renderer(backend, WIDTH, HEIGHT, [SCENE]);
    renderer.changeScene(0);
    renderer.setMaxPathLength(12);
    renderer.setMaxSampleCount(1e12); // never "finished" mid-benchmark

    // Workload invariants — pin the amount of work.
    const invariantsOk =
        renderer.raySize === 512 &&
        renderer.rayCount === 512 * 512 &&
        renderer.maxPathLength === 12 &&
        renderer.activeBlock === 512;

    const stepsPerWave = renderer.maxPathLength;

    function renderWavesFromClean() {
        renderer.needsReset = true;
        renderer.reset();
        let ts = 0;
        for (let w = 0; w < WAVES; w++) {
            renderer.renderBatch(ts, { maxSteps: stepsPerWave });
            ts += 16;
        }
    }

    // Time encode + GPU drain of the fixed workload from a clean state.
    async function timedTrial() {
        const t0 = performance.now();
        renderWavesFromClean();
        await device.queue.onSubmittedWorkDone();
        return performance.now() - t0;
    }

    setStatus("warming up + timing…");
    const trials = [];
    try {
        for (let i = 0; i < TRIALS; i++) {
            const ms = await timedTrial();
            if (i >= WARMUP) trials.push(ms);
        }
    } catch (e) {
        Math.random = origRandom;
        return fail("trial threw: " + e);
    }

    // ---- Correctness: read back the accumulation buffer, build signature ----
    // A harness-owned compute pass reduces the renderer's screenBuffer (an
    // rgba32float TEXTURE_BINDING texture — no core change needed) to a GxG
    // per-sample-normalized luminance grid. This is the converged radiance the
    // renderer produced; any semantic break (geometry/BSDF/init/splat) moves it
    // a lot. Pipeline-validity breaks (e.g. the compose regression) are caught
    // separately by window.__benchGpuError.
    setStatus("reading back image…");
    renderWavesFromClean();
    await device.queue.onSubmittedWorkDone();
    Math.random = origRandom;

    const samples = renderer.samplesTraced;
    const G = 32;
    const reducer = device.createComputePipeline({
        layout: "auto",
        compute: {
            module: device.createShaderModule({
                code: `
struct Dims { width: u32, height: u32, grid: u32, invSamples: f32 }
@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> outBuf: array<f32>;
@group(0) @binding(2) var<uniform> D: Dims;
@compute @workgroup_size(8, 8)
fn cs(@builtin(global_invocation_id) gid: vec3u) {
    if (gid.x >= D.grid || gid.y >= D.grid) { return; }
    let x0 = (gid.x * D.width) / D.grid;
    let x1 = ((gid.x + 1u) * D.width) / D.grid;
    let y0 = (gid.y * D.height) / D.grid;
    let y1 = ((gid.y + 1u) * D.height) / D.grid;
    var sum = 0.0;
    var cnt = 0.0;
    for (var y = y0; y < y1; y = y + 1u) {
        for (var x = x0; x < x1; x = x + 1u) {
            let c = textureLoad(srcTex, vec2i(i32(x), i32(y)), 0).rgb * D.invSamples;
            sum = sum + (0.299 * c.r + 0.587 * c.g + 0.114 * c.b);
            cnt = cnt + 1.0;
        }
    }
    outBuf[gid.y * D.grid + gid.x] = select(0.0, sum / cnt, cnt > 0.0);
}`,
            }),
            entryPoint: "cs",
        },
    });
    const outBuf = device.createBuffer({
        size: G * G * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const stageBuf = device.createBuffer({ size: G * G * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const dimsBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const dimsArr = new ArrayBuffer(16);
    new Uint32Array(dimsArr, 0, 3).set([WIDTH, HEIGHT, G]);
    new Float32Array(dimsArr, 12, 1)[0] = samples > 0 ? 1 / samples : 0;
    device.queue.writeBuffer(dimsBuf, 0, dimsArr);
    const reduceGroup = device.createBindGroup({
        layout: reducer.getBindGroupLayout(0),
        entries: [
            { binding: 0, resource: renderer.screenBuffer.view },
            { binding: 1, resource: { buffer: outBuf } },
            { binding: 2, resource: { buffer: dimsBuf } },
        ],
    });
    const renc = device.createCommandEncoder();
    const rpass = renc.beginComputePass();
    rpass.setPipeline(reducer);
    rpass.setBindGroup(0, reduceGroup);
    rpass.dispatchWorkgroups(Math.ceil(G / 8), Math.ceil(G / 8));
    rpass.end();
    renc.copyBufferToBuffer(outBuf, 0, stageBuf, 0, G * G * 4);
    device.queue.submit([renc.finish()]);
    await stageBuf.mapAsync(GPUMapMode.READ);
    const sig = new Float32Array(stageBuf.getMappedRange().slice(0));
    stageBuf.unmap();

    let anyBad = false;
    let nonzero = 0;
    for (let i = 0; i < sig.length; i++) {
        if (!Number.isFinite(sig[i])) anyBad = true;
        if (sig[i] > 1e-7) nonzero++;
    }
    if (nonzero < 50) anyBad = true; // blank/near-black image → something is broken

    const med = median(trials);
    const mn = Math.min(...trials);
    const mx = Math.max(...trials);
    const mean = trials.reduce((a, b) => a + b, 0) / trials.length;
    const std = Math.sqrt(trials.reduce((a, b) => a + (b - mean) * (b - mean), 0) / trials.length);

    const perf = typeof backend.getPerfSnapshot === "function" ? backend.getPerfSnapshot() : {};

    // Expose the raw signature for capture mode.
    window.__benchSignature = { sig: Array.from(sig), samples, waves: WAVES, G, scene: SCENE };

    // Let any async uncaptured GPU error surface before we read the flag.
    await new Promise((r) => setTimeout(r, 0));
    const gpuError = window.__benchGpuError === true;

    let correctness = "PASS";
    let relerr = "NA";
    let tolerance = "NA";
    let note = "";
    if (gpuError) {
        correctness = "FAIL";
        note = "uncaptured WebGPU error (invalid pipeline / device lost)";
    } else if (anyBad || nonzero < 50) {
        correctness = "FAIL";
        note = `blank/degenerate image (nonzero=${nonzero})`;
    } else if (!invariantsOk) {
        correctness = "FAIL";
        note = `invariants drift raySize=${renderer.raySize} rayCount=${renderer.rayCount} maxPath=${renderer.maxPathLength} activeBlock=${renderer.activeBlock}`;
    } else if (captureMode) {
        correctness = "NOREF";
        note = "capture mode";
    } else {
        let ref = null;
        try {
            const resp = await fetch("./reference.json", { cache: "no-store" });
            if (resp.ok) ref = await resp.json();
        } catch {
            /* no reference yet */
        }
        if (!ref || !Array.isArray(ref.sig)) {
            correctness = "NOREF";
            note = "no reference.json";
        } else {
            tolerance = ref.tolerance;
            let num = 0,
                den = 0;
            for (let i = 0; i < sig.length; i++) {
                const d = sig[i] - ref.sig[i];
                num += d * d;
                den += ref.sig[i] * ref.sig[i];
            }
            const e = den > 0 ? Math.sqrt(num / den) : Infinity;
            relerr = e.toFixed(6);
            correctness = e <= ref.tolerance ? "PASS" : "FAIL";
            if (correctness === "FAIL") note = "image relerr exceeds tolerance";
        }
    }

    emit({
        objective: correctness === "FAIL" ? "NA" : med.toFixed(4),
        correctness,
        backend: backend.caps.kind,
        adapter: adapterDesc,
        scene: SCENE,
        resolution: `${WIDTH}x${HEIGHT}`,
        waves: WAVES,
        median_ms: med.toFixed(4),
        min_ms: mn.toFixed(4),
        max_ms: mx.toFixed(4),
        std_ms: std.toFixed(4),
        trials_ms: "[" + trials.map((t) => t.toFixed(2)).join(", ") + "]",
        relerr,
        tolerance,
        invariants: invariantsOk ? "ok" : "DRIFT",
        gpu_error: gpuError ? "YES" : "no",
        nonzero_cells: nonzero,
        samples,
        compute_dispatches: perf.computeDispatches ?? "NA",
        draw_calls: perf.drawCalls ?? "NA",
        submits: perf.submits ?? "NA",
        note,
    });
    setStatus("done");
}

main().catch((e) => fail("uncaught: " + (e && e.stack ? e.stack : e)));
