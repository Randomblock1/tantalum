# OPTIMIZE.md — Tantalum WebGPU trace-throughput optimization

Autonomous optimization run (auto-optimize skill). Branch: `auto-optimize/jun26`.

## Objective metric (one scalar, minimize)

**`objective` = median wall-clock milliseconds to render a fixed workload** on the
real WebGPU backend in a browser. Lower is better.

Fixed workload = render `WAVES` complete light-transport waves of the renderer at a
fixed resolution and ray count, driving the real `Renderer.renderBatch` path, then
block on `device.queue.onSubmittedWorkDone()`. Reported as the median of several
timed trials (warmup trials dropped) plus min/spread.

This is the user-facing quantity: convergence speed of the Monte-Carlo renderer.
A faster number = the image converges (denoises) faster.

## Correctness gate (must stay true, else the result is discarded)

The optimized renderer must converge to the **same image** as the baseline, and must
do the **same amount of work**. Concretely the harness checks, every run:

1. **Workload invariants** (pins the amount of work so "do less" isn't a fake win):
   `raySize === 512`, `rayCount === 262144`, `maxPathLength === 12`,
   `activeBlock === 512`. Any drift → `correctness: FAIL`.
2. **Image match**: read back the accumulated `screenBuffer`, normalize by samples,
   downsample to a 32×32 luminance signature, and compare to the frozen golden
   signature in `bench/reference.json` by relative L2 error. Must be
   `relerr <= tolerance` and contain no NaN/Inf. The tolerance is calibrated from
   baseline run-to-run self-variance (GPU additive-blend ordering is the only
   nondeterminism once `Math.random` is seeded).

If either check fails, the change is reverted no matter how fast it is.

## Editable core (the agent may rewrite freely)

- `shaders/wgsl/*.wgsl` — the GPU kernels (init, trace, scene*, intersect, bsdf,
  rand, csg, ray, pass, compose). Geometry/BSDF semantics are protected by the
  image-match gate, so these are fair game for speed as long as the image holds.
- `src/backend/webgpu.js` and helpers (`webgpu-bind-group-cache.js`,
  `webgpu-ray-state.js`, `webgpu-uniform-ring.js`, `webgpu-managed-resource.js`,
  `webgpu-perf.js`, `wgsl-loader.js`) — command encoding, dispatch, pass batching.
- `src/tantalum-core.js` — batching/scheduling (`renderBatch`, `encodeTraceStep`).

## Frozen surface (NEVER edit — the referee)

- `bench/harness.html`, `bench/harness.js` — measurement: fixtures, timing,
  correctness gate, signature computation, metrics block. Owns the inputs.
- `bench/run.mjs` — Playwright runner that drives a real browser and prints metrics.
- `bench/reference.json` — golden image signature + tolerance.
- `OPTIMIZE.md`, `results.tsv`.
- Everything in `tests/` (existing unit/e2e tests must keep passing as a sanity net).

The harness computes the metric and the correctness check itself; the core never
reports its own score.

## How to run

A Vite dev server must be running at `http://127.0.0.1:5173` (`npm run dev`).

```bash
node bench/run.mjs            # prints the ===METRICS=== block (one timed run)
node bench/run.mjs --capture  # (re)writes bench/reference.json from current code
```

Loop usage: `node bench/run.mjs > run.log 2>&1` then `grep -A30 ===METRICS=== run.log`.

## Comparability / noise handling

- `Math.random` is seeded inside the harness before the renderer is built, so initial
  ray seeds (and thus the whole RNG sequence) are fixed across runs and across
  experiments. The only nondeterminism is GPU additive-blend ordering in the splat
  pass, which is tiny at convergence.
- Real GPU (Metal via Chromium-for-Testing, headed) — wall-clock is noisy, so the
  objective is a **median of trials** with warmup dropped. Keep a change only if the
  median improves by more than the noise margin (calibrated from baseline spread;
  default ≈ 4% or 3× the baseline trial std, whichever is larger).
- Simplicity is the tiebreaker: a change that removes code and holds the metric flat
  is a keep; a tiny gain with a big complexity cost is a discard.

## Baseline

See `results.tsv` (untracked). First row is the unmodified core.

## Results so far (jun26, Apple Metal / Chromium-for-Testing, headed)

**The unmodified WebGPU path was broken** before any optimization: commit
`c2b210f` ("Optimize WebGPU frame batching") set `minBindingSize: 16` on the
`compose` and `ray`/splat uniform bindings, but those WGSL structs are 32 bytes
(a `vec3f` pad → 16-byte alignment → struct rounds to 32). Dawn rejected both
render pipelines as invalid, so the renderer drew **nothing** on real hardware.
Fixed in `6c22b1f` (make the pads three scalar `f32`s → true 16-byte structs).
This is the dominant win: blank/garbage → correct image. The fix is independent
of the harness and worth landing on master.

GPU-time breakdown of the (now working) renderer, scene6 @ 512×288:
- **splat (line rasterization) ≈ 80%** — the bottleneck. ~2.6 ms per draw for
  262144 line instances × 12 bounces × 24 waves.
- trace (compute) ≈ 3%, composite ≈ negligible, per-wave CPU/transition
  overhead ≈ 16%.

The splat is **hardware-bound** on Apple Metal (TBDR). Isolated A/B tests:
- `exp1` rgba16float blend targets → no speedup (TBDR blends in tile memory, so
  format ≠ bandwidth) AND breaks the image (fp16 accumulation). **discarded.**
- `exp2/3` storage→vertex-fetch + narrow attributes → image identical but ~0.8%
  *slower*; splat read cost is path/format-independent. **discarded.**
- `exp4` skip the unused alpha-channel write in the splat → consistent ~0.8%
  faster, image identical. **kept.**

Splat splits ~1.5 ms fixed geometry/binning + ~1.0 ms fragment/fillrate; neither
half yields to format/read-path/attribute-width changes. The remaining ~16%
per-wave overhead is GPU compute↔render transitions forced by the 2-buffer
ping-pong; reducing it needs a multi-buffer restructure (batch all traces, then
all splats) — a larger, riskier change not yet attempted.

**Measurement note:** absolute ms drifts ~8% across separate browser launches
(thermal). Only *interleaved same-session A/B* (checkout baseline, run; checkout
candidate, run; repeat) is trustworthy for keep/revert. The image gate is rock
solid: deterministic-seeded, self-variance relerr ≈ 5e-6.
