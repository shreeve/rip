// The host's global object: a lowering reaches a host global through it
// where a source binding claims the bare name (`__global.Map`).
const __global = globalThis;

export { __global };
