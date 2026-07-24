import assert from "node:assert/strict";
import test from "node:test";

import { createProceduralSplatDrawArgs, getRayStateLayout } from "../../src/backend/webgpu-ray-state.js";

test("getRayStateLayout describes the split WebGPU ray-state buffers", () => {
    assert.deepEqual(getRayStateLayout(8), {
        rayCount: 64,
        posDirByteLength: 64 * 16,
        rngByteLength: 64 * 16,
        rgbLambdaByteLength: 64 * 16,
    });
});

test("createProceduralSplatDrawArgs converts legacy draw counts into one flat line-list draw", () => {
    // One non-instanced draw of 2 vertices per ray segment (ray index = vertexIndex>>1).
    // Same total vertex work as the old 2-vertices-x-N-instances shape, but the GPU
    // batches it in wide SIMD groups instead of one tiny instance per primitive.
    assert.deepEqual(createProceduralSplatDrawArgs(8 * 4 * 2), {
        vertexCount: 64,
        instanceCount: 1,
    });
});
