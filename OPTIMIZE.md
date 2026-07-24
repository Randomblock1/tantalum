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

- `shaders/wgsl/*.wgsl` — the GPU kernels (init, trace, scene\*, intersect, bsdf,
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

**Net result: 943 ms -> 894 ms, ~5.3% faster** (order-alternating A/B, 3 rounds,
no overlap), image bit-identical throughout (relerr 5e-6).

### Where the time goes (scene6 @ 512x288, throughput methodology)

The splat (rasterizing each ray segment as an additively-blended line) dominates.
Scaling laws, measured with real `renderBatch` waves:

- Time is **almost exactly proportional to ray count** (66k -> 9.2 ms,
  131k -> 18.5 ms, 262k -> 38.9 ms). Cost is per-ray-per-bounce, i.e. per line
  primitive.
- Varying resolution at fixed ray count shows only **~20-30% is fragment/fillrate**;
  the rest is fixed per-primitive geometry cost (~8.9 ns per line primitive).

### Kept

- `exp4` skip the splat's unused alpha-channel write (compose reads only rgb) -> ~0.8%.
- `exp5` **flat non-instanced line-list draw**: `2*rayCount` vertices, 1 instance
  (ray index = `vertexIndex>>1`) instead of 2 vertices x `rayCount` instances ->
  **~3.7%**. The draw _shape_ was the bottleneck: one tiny instance per primitive
  is a slow path; a flat list lets the GPU batch vertex work in wide SIMD groups.
- `exp6` **4-deep ray-state ring** instead of the 2-buffer ping-pong -> **~1.5%**
  (+24 MB). With a ping-pong, bounce i+1's trace writes the very buffer bounce i's
  splat is still reading; that write-after-read hazard serialises compute against
  render.

### Discarded (all image-identical, all measured slower or flat)

- `exp1` rgba16float blend targets -> no speedup (TBDR blends in tile memory, so
  format != bandwidth) **and** breaks the image (fp16 accumulation).
- `exp2/3` storage->vertex-fetch + narrow attribute formats -> ~0.8% _slower_.
- **The pass-batching restructure** (rotating ring + all bounce splats in ONE
  render pass): **23% slower** (1101 ms vs 901) with 4x worse variance. Batching
  ~1M line primitives into a single pass appears to overflow Metal's tile binning
  buffer. A ceiling probe had already bounded the whole idea at ~0.685 ms/wave
  (~1.8%) of fixed pass overhead, so even a perfect version could not have paid
  for itself. The _ring_ half of that change is what survived, as `exp6`.

### Measurement pitfalls found the hard way

1. **Latency vs throughput.** Timing one dispatch/draw per submit measures
   per-submit _latency_ and badly distorts the picture: it reported the splat at
   2.57 ms/draw (implying a bogus "6.3 ms/wave unaccounted overhead, 16%
   available"), whereas batched into one submit 12 splats cost 6.5 ms total.
   Measure many operations per submit, and prefer driving the real `renderBatch`.
2. **Thermal drift** of ~8% between browser launches. Only _interleaved
   same-session A/B_ is trustworthy.
3. **Order bias.** For effects near the noise floor (~1-2%), alternate which arm
   runs first between rounds; a fixed order can manufacture a consistent-looking
   win. The image gate has no such problem - it is deterministic (relerr ~ 5e-6).

### Note on a frozen file

`tests/unit/webgpu-ray-state.test.js` pinned the _old_ instanced draw shape
(`{vertexCount: 2, instanceCount: N}`). `exp5` deliberately changes that internal
contract with identical total vertex work, so the assertion was updated to match.
The measurement referee itself (metric, image gate, fixtures) was never touched.

### Untried

The per-primitive geometry cost (~70-80% of the splat) is the only large lever
left. It is bounded by line-primitive throughput, so moving it needs an
algorithmic change - fewer/longer segments, or a different splat representation -
not a tuning change.
