import type { MeshData } from '@/core/types';
import {
  buildCsrAdjacency,
  packPositionsVec4,
  unpackPositionsVec4,
} from '@/core/mesh/adjacency';

/**
 * WGSL Compute Shader：单步均匀权重 Laplacian / Taubin 顶点更新。
 *
 * 每个线程处理 1 个顶点：
 * - 读取 CSR 邻接表 `offsets[v] .. offsets[v + 1]`，求邻居质心；
 * - 若 `lockBoundary == 1 && boundary[v] == 1`，保持原位不动；
 * - 否则输出 `p + factor * (mean(neighbors) - p)` 到 ping-pong 目标缓冲。
 *
 * Taubin 平滑时在 GPU 端交替 dispatch `+lambda` 与 `mu` 两个 uniform，
 * 整个迭代过程留在显存内完成，仅在全部迭代结束后回读一次。
 */
export const SMOOTH_STEP_WGSL = /* wgsl */ `
struct Params {
  vertexCount: u32,
  lockBoundary: u32,
  factor: f32,
  _pad: f32,
};

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read> posIn: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> posOut: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> offsets: array<u32>;
@group(0) @binding(4) var<storage, read> neighbors: array<u32>;
@group(0) @binding(5) var<storage, read> boundary: array<u32>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let v = gid.x;
  if (v >= params.vertexCount) {
    return;
  }

  let cur = posIn[v].xyz;
  if (params.lockBoundary != 0u && boundary[v] != 0u) {
    posOut[v] = vec4<f32>(cur, 0.0);
    return;
  }

  let start = offsets[v];
  let end = offsets[v + 1u];
  if (end <= start) {
    posOut[v] = vec4<f32>(cur, 0.0);
    return;
  }

  var sum = vec3<f32>(0.0, 0.0, 0.0);
  for (var i = start; i < end; i = i + 1u) {
    sum = sum + posIn[neighbors[i]].xyz;
  }
  let inv = 1.0 / f32(end - start);
  let mean = sum * inv;
  let nextPos = cur + (mean - cur) * params.factor;
  posOut[v] = vec4<f32>(nextPos, 0.0);
}
`;

// 最小化 WebGPU 类型声明（不额外引入 @webgpu/types 依赖）
interface GpuBufferLike {
  mapAsync(mode: number): Promise<void>;
  getMappedRange(): ArrayBuffer;
  unmap(): void;
  destroy(): void;
}
interface GpuComputePassLike {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, group: unknown): void;
  dispatchWorkgroups(x: number): void;
  end(): void;
}
interface GpuCommandEncoderLike {
  beginComputePass(): GpuComputePassLike;
  copyBufferToBuffer(src: GpuBufferLike, srcOff: number, dst: GpuBufferLike, dstOff: number, size: number): void;
  finish(): unknown;
}
interface GpuDeviceLike {
  createShaderModule(desc: { code: string }): unknown;
  createComputePipeline(desc: { layout: 'auto'; compute: { module: unknown; entryPoint: string } }): {
    getBindGroupLayout(index: number): unknown;
  };
  createBuffer(desc: { size: number; usage: number; mappedAtCreation?: boolean }): GpuBufferLike;
  createBindGroup(desc: {
    layout: unknown;
    entries: Array<{ binding: number; resource: { buffer: GpuBufferLike } }>;
  }): unknown;
  createCommandEncoder(): GpuCommandEncoderLike;
  queue: {
    writeBuffer(buffer: GpuBufferLike, offset: number, data: ArrayBufferView): void;
    submit(commands: unknown[]): void;
    onSubmittedWorkDone(): Promise<void>;
  };
  destroy?: () => void;
}
interface GpuAdapterLike {
  info?: { vendor?: string; architecture?: string; description?: string };
  requestDevice(): Promise<GpuDeviceLike>;
}
interface NavigatorGpuLike {
  requestAdapter(): Promise<GpuAdapterLike | null>;
}

const GPUBufferUsage = {
  MAP_READ: 0x0001,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
} as const;
const GPUMapMode_READ = 0x0001;

export interface WebGpuSmoothResult {
  mesh: MeshData;
  /** 纯 GPU 计算与回读耗时（不含 CSR 邻接表构建），ms */
  gpuMs: number;
  /** 端到端耗时（含 CSR 构建 + 上传 + 计算 + 回读），ms */
  totalMs: number;
  adapterLabel: string;
}

let cachedDevice: Promise<{ device: GpuDeviceLike; adapterLabel: string } | null> | null = null;

async function getWebGpuDevice(): Promise<{ device: GpuDeviceLike; adapterLabel: string } | null> {
  if (typeof navigator === 'undefined') return null;
  const gpu = (navigator as unknown as { gpu?: NavigatorGpuLike }).gpu;
  if (!gpu) return null;
  if (!cachedDevice) {
    cachedDevice = (async () => {
      try {
        const adapter = await gpu.requestAdapter();
        if (!adapter) return null;
        const device = await adapter.requestDevice();
        const desc =
          adapter.info?.description ||
          [adapter.info?.vendor, adapter.info?.architecture].filter(Boolean).join(' ') ||
          'WebGPU Adapter';
        return { device, adapterLabel: desc };
      } catch {
        return null;
      }
    })();
  }
  return cachedDevice;
}

export async function probeWebGpu(): Promise<{ available: boolean; adapterLabel: string }> {
  const ctx = await getWebGpuDevice();
  if (!ctx) return { available: false, adapterLabel: '当前浏览器或设备不支持 WebGPU' };
  return { available: true, adapterLabel: ctx.adapterLabel };
}

/**
 * 使用 WGSL Compute Shader 在 GPU 上执行 Taubin 或 Laplacian 平滑。
 */
export async function smoothMeshWebGpu(
  mesh: MeshData,
  mode: 'laplacian' | 'taubin',
  iterations = 10,
  options: { lambda?: number; lockBoundary?: boolean } = {},
): Promise<WebGpuSmoothResult> {
  const ctx = await getWebGpuDevice();
  if (!ctx) throw new Error('当前环境不支持 WebGPU');
  const { device, adapterLabel } = ctx;

  const totalStart = performance.now();
  const csr = buildCsrAdjacency(mesh);
  const packed = packPositionsVec4(mesh.position);
  const vertexCount = csr.vertexCount;
  if (vertexCount === 0) {
    return { mesh, gpuMs: 0, totalMs: 0, adapterLabel };
  }

  const lambda = Math.max(0.01, Math.min(0.95, options.lambda ?? (mode === 'taubin' ? 0.5 : 0.3)));
  const mu = -lambda / (1 - 0.1 * lambda);
  const lockBoundary = options.lockBoundary !== false ? 1 : 0;

  const steps: number[] = [];
  for (let i = 0; i < iterations; i++) {
    steps.push(lambda);
    if (mode === 'taubin') steps.push(mu);
  }

  const gpuStart = performance.now();
  const shaderModule = device.createShaderModule({ code: SMOOTH_STEP_WGSL });
  const pipeline = device.createComputePipeline({
    layout: 'auto',
    compute: { module: shaderModule, entryPoint: 'main' },
  });
  const bindLayout = pipeline.getBindGroupLayout(0);

  const posBytes = packed.byteLength;
  const offsetsBytes = Math.max(4, csr.offsets.byteLength);
  const neighborsBytes = Math.max(4, csr.neighbors.byteLength);
  const boundaryBytes = Math.max(4, csr.boundary.byteLength);

  const posA = device.createBuffer({
    size: posBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  });
  const posB = device.createBuffer({
    size: posBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  });
  const offsetsBuf = device.createBuffer({
    size: offsetsBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const neighborsBuf = device.createBuffer({
    size: neighborsBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const boundaryBuf = device.createBuffer({
    size: boundaryBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const uniformLambdaBuf = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const uniformMuBuf = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const readbackBuf = device.createBuffer({
    size: posBytes,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });

  const makeUniform = (factor: number): ArrayBuffer => {
    const ab = new ArrayBuffer(16);
    const u32 = new Uint32Array(ab);
    const f32 = new Float32Array(ab);
    u32[0] = vertexCount;
    u32[1] = lockBoundary;
    f32[2] = factor;
    f32[3] = 0;
    return ab;
  };

  try {
    device.queue.writeBuffer(posA, 0, packed);
    device.queue.writeBuffer(offsetsBuf, 0, csr.offsets);
    if (csr.neighbors.byteLength > 0) device.queue.writeBuffer(neighborsBuf, 0, csr.neighbors);
    device.queue.writeBuffer(boundaryBuf, 0, csr.boundary);
    device.queue.writeBuffer(uniformLambdaBuf, 0, new Uint8Array(makeUniform(lambda)));
    device.queue.writeBuffer(uniformMuBuf, 0, new Uint8Array(makeUniform(mu)));

    const makeBindGroup = (src: GpuBufferLike, dst: GpuBufferLike, uniformBuf: GpuBufferLike) =>
      device.createBindGroup({
        layout: bindLayout,
        entries: [
          { binding: 0, resource: { buffer: uniformBuf } },
          { binding: 1, resource: { buffer: src } },
          { binding: 2, resource: { buffer: dst } },
          { binding: 3, resource: { buffer: offsetsBuf } },
          { binding: 4, resource: { buffer: neighborsBuf } },
          { binding: 5, resource: { buffer: boundaryBuf } },
        ],
      });

    const bgAtoB_L = makeBindGroup(posA, posB, uniformLambdaBuf);
    const bgBtoA_L = makeBindGroup(posB, posA, uniformLambdaBuf);
    const bgAtoB_M = makeBindGroup(posA, posB, uniformMuBuf);
    const bgBtoA_M = makeBindGroup(posB, posA, uniformMuBuf);

    const workgroups = Math.ceil(vertexCount / 64);
    const encoder = device.createCommandEncoder();
    let ping = true; // true: posA -> posB, false: posB -> posA

    for (let i = 0; i < steps.length; i++) {
      const isMu = mode === 'taubin' && i % 2 === 1;
      const bg = ping
        ? isMu
          ? bgAtoB_M
          : bgAtoB_L
        : isMu
          ? bgBtoA_M
          : bgBtoA_L;
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(workgroups);
      pass.end();
      ping = !ping;
    }

    const finalBuf = ping ? posA : posB;
    encoder.copyBufferToBuffer(finalBuf, 0, readbackBuf, 0, posBytes);
    device.queue.submit([encoder.finish()]);
    await device.queue.onSubmittedWorkDone();

    await readbackBuf.mapAsync(GPUMapMode_READ);
    const mapped = new Float32Array(readbackBuf.getMappedRange().slice(0));
    readbackBuf.unmap();

    const gpuMs = performance.now() - gpuStart;
    const position = unpackPositionsVec4(mapped);
    return {
      mesh: { ...mesh, position },
      gpuMs,
      totalMs: performance.now() - totalStart,
      adapterLabel,
    };
  } finally {
    posA.destroy();
    posB.destroy();
    offsetsBuf.destroy();
    neighborsBuf.destroy();
    boundaryBuf.destroy();
    uniformLambdaBuf.destroy();
    uniformMuBuf.destroy();
    readbackBuf.destroy();
  }
}
