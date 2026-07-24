export function getRayStateLayout(size) {
    const rayCount = size * size;
    const componentByteLength = rayCount * 16;
    return {
        rayCount,
        posDirByteLength: componentByteLength,
        rngByteLength: componentByteLength,
        rgbLambdaByteLength: componentByteLength,
    };
}

export function createProceduralSplatDrawArgs(raysDrawCount) {
    // Flat line-list: raysDrawCount vertices (2 per ray segment), a single instance.
    // See shaders/wgsl/ray.wgsl - ray index is vertexIndex>>1.
    return {
        vertexCount: raysDrawCount,
        instanceCount: 1,
    };
}
