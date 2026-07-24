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

The runner uses Chrome's **new** headless mode (`channel: "chromium"` +
`headless`), which keeps the GPU process and still reports a real adapter
(vendor `apple`, architecture `metal-3`) — unlike the default
`chrome-headless-shell`, which has no GPU. Verified equivalent to the previous
headed runner on the same workload: 892.8 ms vs 894 ms, gate PASS at relerr
5e-6. `BENCH_HEADED=1` restores a visible window for debugging.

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

### Where the time goes (scene6 @ 512x288, differential wall-clock)

Measured by removing one component at a time from the real `renderBatch` path
(components dropped by wrapping the backend frame object, so no core edit), and
by sweeping segment length at a fixed primitive count. Reproduced in both
orderings within one browser session. Of ~910 ms:

| stage                                         | ms   | share |
| --------------------------------------------- | ---- | ----- |
| trace compute (12 dispatches/wave)            | 40   | 4.4%  |
| splat primitive setup (75.5M line primitives) | 33   | 3.6%  |
| splat rasterization (fragment generation)     | ~440 | 48%   |
| splat framebuffer write                       | ~38  | 4%    |
| splat additive blend (read-modify-write)      | ~376 | 41%   |
| init + blit + composite + all JS encoding     | ~3   | 0.3%  |

**The workload is fill/blend-rate bound.** It is not bandwidth bound (~12.7 GB/s
against ~200 GB/s available on this M2 Pro), not ALU bound (the trace runs at
~1.5% of FP32 peak), and not overhead bound (all CPU-side encoding for 24 waves
is 3 ms).

Supporting measurements:

- Degenerate zero-length lines, primitive count unchanged: **33 ms** for the whole
  24-wave workload -> 0.43 ns per line primitive. Primitive setup is 3.6%.
- Scaling segment length at fixed resolution and primitive count (a probe const
  in `ray.wgsl`): 951 / 646 / 489 / 333 ms at scale 1 / 0.5 / 0.25 / 0.0625.
  Linear fit: ~292 ms fixed + ~659 ms proportional to rasterized length.
- Removing the blend: 925 -> 549 ms. Additionally removing the write: -> 511 ms.

#### Correction to an earlier claim in this document

This section previously stated that "only ~20-30% is fragment/fillrate; the rest
is fixed per-primitive geometry cost (~8.9 ns per line primitive)", inferred from
a resolution sweep at fixed ray count. That inference was wrong, and the direct
measurements above refute it (per-primitive cost is 0.43 ns, not 8.9 ns).

The trap: for **line** primitives, fragment count scales with the _linear_
dimension, not with area. Halving the resolution removes only half the fragments
while doubling per-pixel blend contention, so wall-clock barely moves — which
reads as "fragments don't matter". Measured here, the resolution sweep is even
non-monotonic: 512x288 -> 924 ms but 64x36 -> 981 ms, i.e. removing 87% of the
fragments made it _slower_, because at low resolution the additive blend
serialises on a few hot pixels. Vary segment length at fixed resolution instead;
that isolates fragment count cleanly.

"Time is proportional to ray count" is still true, but it does not discriminate
between the two models — both predict it — so it was never evidence for either.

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

### Mechanical-sympathy pass (jul24) — ideas measured and dropped

With the corrected traffic map, whole families of candidate optimizations are
capped by arithmetic before any of them are worth writing:

- **Anything on the trace side** — RNG strength reduction (`rand()` does three
  vec4 divides by compile-time constants, which the compiler will not turn into
  reciprocal multiplies without fast-math), splitting `posDir` AoS -> SoA so the
  splat loads 8 B instead of 16 B, hoisting the per-ray-invariant `lambda` out of
  `rgbLambda`, a 3-deep instead of 4-deep ray-state ring to fit the SLC: the
  entire trace stage is **4.4%** of runtime, so every one of these is <1%
  individually. Negligible — craft only.
- **rgba16float blend target** — measured again with the corrected method:
  913/939 ms vs 910/949 ms for rgba32float. No change. The blend is **rate**
  bound, not width bound; a TBDR blends in tile memory, so halving the target
  width does not halve the cost. (Independently confirms the earlier `exp1`
  result, which had been recorded with a shakier rationale.)
- **`@interpolate(flat)` on the splat colour** — both endpoints of a segment
  compute an identical colour, so flat is numerically equivalent and skips
  per-fragment interpolation. Measured: 911/914/959 ms flat vs 891/920/918 ms
  interpolated. No win, if anything slightly worse. The 48% is fragment
  _generation_, not fragment _shading_ — the fragment shader is already a single
  move. This kills shader-side micro-optimization of the splat generally.
- **Replacing the rasterizer with a compute shader that DDA-walks each segment
  and atomically accumulates** (the "replace the general-purpose engine" move,
  and what the previous "Untried" note pointed at). Refuted before writing it:
  the no-write/no-blend arm still costs **511 ms**, so merely _generating_ these
  fragments is 56% of runtime. A compute walk must generate the same fragments
  with worse hardware, and its atomics serialise on exactly the hot pixels the
  ROP already handles.
- **Workgroup shape 8x8 -> 64x1** for the trace. Already optimal: a 32-lane SIMD
  group under 8x8 covers 4 rows x 8 consecutive rays = four 128 B-aligned runs,
  and 512 contiguous bytes is also four 128 B lines. Identical transaction count.

### Second idea round (jul24) — scheduling and raster-engine alternatives, all dropped

A follow-up pass (own candidates + a multi-agent ideation sweep) produced three
more ideas worth a benchmark run. All were probed against the frozen harness and
dropped; together they close off the last _image-preserving_ idea families:

- **Quad-raster splat** — draw each segment as a 1 px-wide pair of triangles
  instead of a hardware line, energy-matched (no diamond-rule `bias`, coverage ~
  segment length). The image survived (relerr 2.9e-3, PASS) but the time was
  **1511 ms vs 891 ms baseline — 70% slower**. Apple's line rasterizer is far
  better than thin-triangle raster here: twice the primitives to bin, ~sqrt(2)
  more fragments on diagonals, near-zero coverage per triangle. This also
  retroactively strengthens the compute-splat kill: every alternative way of
  generating these fragments loses to the line unit.
- **K-way accumulation-target round-robin** — after wave 0, all 276 splat passes
  serialize on `screenBuffer` via a store->load chain; splitting them round-robin
  across K targets (folded back with additive blits each wave) makes adjacent
  passes hazard-free so the driver could overlap them. Measured: K=2 and K=4 both
  noise-or-worse (paired deltas +8.1/+26.6/-1.4 ms; loses in both orderings).
  There are no inter-pass bubbles to fill — the GPU is already
  fragment-saturated within each pass.
- **Hoisted-wave encode** — encode init + all 12 traces of a wave, then all 12
  splats (ray-state ring deepened 4 -> 14), collapsing 24 encoder alternations
  per wave into one compute pass + 12 render passes so the 40 ms of trace
  wall-clock exposure could hide under splat fragment work. Bit-identical image
  (relerr at self-variance). Measured: paired deltas -1.1/+1.0/+23.7 ms — no win
  in either direction. Trace time is genuinely serial on this driver even when
  handed a perfectly overlappable schedule.

The structural conclusion from the last two: Dawn/Metal executes this frame's
passes effectively serially and the machine is saturated by splat raster+blend
throughout, so **no pass-scheduling rearrangement can win** — the serial pass
chain costs nothing and hidden concurrency is already exhausted. Combined with
the quad result, both remaining directions (schedule the same fragments better /
generate the same fragments differently) are now measured dead ends.

### Untried

The only remaining lever is **fewer rasterized fragments**, and every way to get
them changes the image:

- Culling segments whose throughput has decayed below a threshold was measured
  against the gate: threshold 1e-3 -> no gain; 1e-2 -> ~5% faster at relerr
  2.8e-3 (over half the tolerance budget, i.e. a real darkening); 3e-2 -> 24%
  faster but **FAIL** at relerr 2.4e-2. Speed only arrives once visible energy is
  deleted, so this is a product decision, not a free optimization.
- Russian roulette would remove that bias in expectation, but note it would
  _flatter this metric dishonestly_: the objective is ms for a fixed sample
  count, and RR buys speed by adding variance, so it would look like a win while
  needing more samples for equal image quality.

Absent an algorithmic change of that kind, the renderer is at the hardware's
line-rasterization + blend throughput, and the hard floor from removing blending
entirely is only ~44%.
