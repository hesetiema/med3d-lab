import type { MeshData } from '@/core/types';

/**
 * 程序化测试模型。
 *
 * 用途：
 * 1. 离线可用的内置示例，不依赖网络与外部资源。
 * 2. 单测的"解析解"基准：立方体体积/面积、球体曲率、圆柱厚度都可手算。
 *
 * 所有形状统一为闭合、绕向朝外的索引网格，可直接用于布尔运算与封口。
 */

export interface SampleDefinition {
  id: string;
  name: string;
  /** 一句话说明，展示在导入面板 */
  note: string;
  create: () => MeshData;
}

function ensureOutward(mesh: MeshData): MeshData {
  const { position, index } = mesh;
  if (!index) return mesh;
  let volume = 0;
  for (let t = 0; t < index.length; t += 3) {
    const a = index[t] * 3, b = index[t + 1] * 3, c = index[t + 2] * 3;
    const ax = position[a], ay = position[a + 1], az = position[a + 2];
    const bx = position[b], by = position[b + 1], bz = position[b + 2];
    const cx = position[c], cy = position[c + 1], cz = position[c + 2];
    volume +=
      (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
  }
  if (volume >= 0) return mesh;
  const flipped = new Uint32Array(index.length);
  for (let t = 0; t < index.length; t += 3) {
    flipped[t] = index[t];
    flipped[t + 1] = index[t + 2];
    flipped[t + 2] = index[t + 1];
  }
  return { ...mesh, index: flipped };
}

/** 轴对齐立方体，边长 size（mm） */
export function createBox(size = 100): MeshData {
  const h = size / 2;
  const position = new Float32Array([
    -h, -h, -h, h, -h, -h, h, h, -h, -h, h, -h,
    -h, -h, h, h, -h, h, h, h, h, -h, h, h,
  ]);
  const index = new Uint32Array([
    0, 3, 2, 0, 2, 1, // -Z
    4, 5, 6, 4, 6, 7, // +Z
    0, 4, 7, 0, 7, 3, // -X
    1, 2, 6, 1, 6, 5, // +X
    0, 1, 5, 0, 5, 4, // -Y
    3, 7, 6, 3, 6, 2, // +Y
  ]);
  return ensureOutward({ position, index });
}

/** UV 球，单极点、经线闭合，保证流形 */
export function createSphere(radius = 50, slices = 64, stacks = 32): MeshData {
  const positions: number[] = [];
  const north = 0;
  positions.push(0, radius, 0);

  const ringStart: number[] = [];
  for (let i = 1; i < stacks; i++) {
    const phi = (Math.PI * i) / stacks;
    const y = radius * Math.cos(phi);
    const r = radius * Math.sin(phi);
    ringStart.push(positions.length / 3);
    for (let j = 0; j < slices; j++) {
      const theta = (2 * Math.PI * j) / slices;
      positions.push(r * Math.cos(theta), y, r * Math.sin(theta));
    }
  }

  const south = positions.length / 3;
  positions.push(0, -radius, 0);

  const index: number[] = [];
  const firstRing = ringStart[0];
  for (let j = 0; j < slices; j++) {
    const a = firstRing + j;
    const b = firstRing + ((j + 1) % slices);
    index.push(north, b, a);
  }

  for (let i = 0; i < ringStart.length - 1; i++) {
    const up = ringStart[i];
    const down = ringStart[i + 1];
    for (let j = 0; j < slices; j++) {
      const jn = (j + 1) % slices;
      const a = up + j, b = up + jn, c = down + jn, d = down + j;
      index.push(a, b, c, a, c, d);
    }
  }

  const lastRing = ringStart[ringStart.length - 1];
  for (let j = 0; j < slices; j++) {
    const a = lastRing + j;
    const b = lastRing + ((j + 1) % slices);
    index.push(south, a, b);
  }

  return ensureOutward({
    position: new Float32Array(positions),
    index: new Uint32Array(index),
  });
}

/** 圆柱，半径 radius、高 height，用于测厚与曲率基准 */
export function createCylinder(radius = 30, height = 120, slices = 64): MeshData {
  const positions: number[] = [];
  const hh = height / 2;
  for (let j = 0; j < slices; j++) {
    const theta = (2 * Math.PI * j) / slices;
    positions.push(radius * Math.cos(theta), -hh, radius * Math.sin(theta));
  }
  for (let j = 0; j < slices; j++) {
    const theta = (2 * Math.PI * j) / slices;
    positions.push(radius * Math.cos(theta), hh, radius * Math.sin(theta));
  }
  const bottomCenter = positions.length / 3;
  positions.push(0, -hh, 0);
  const topCenter = positions.length / 3;
  positions.push(0, hh, 0);

  const index: number[] = [];
  for (let j = 0; j < slices; j++) {
    const jn = (j + 1) % slices;
    const b0 = j, b1 = jn;
    const t0 = slices + j, t1 = slices + jn;
    index.push(b0, b1, t1, b0, t1, t0);
    index.push(bottomCenter, b1, b0);
    index.push(topCenter, t0, t1);
  }

  return ensureOutward({
    position: new Float32Array(positions),
    index: new Uint32Array(index),
  });
}

/**
 * 高面数球，用于性能基准（PERF-003）。
 * stacks × slices × 2 个三角形，默认约 100 万面。
 */
export function createHighPolySphere(targetTriangles: number): MeshData {
  const slices = Math.max(8, Math.round(Math.sqrt(targetTriangles / 2) * 1.02));
  const stacks = Math.max(4, Math.round(targetTriangles / (slices * 2)) + 1);
  return createSphere(80, slices, stacks);
}

/** 带缺陷的网格：开放边 + 重复顶点 + 退化三角形，用于 MESH-001 验证 */
export function createFlawedBox(size = 80): MeshData {
  const base = createBox(size);
  const index = base.index!;
  const positions: number[] = Array.from(base.position);
  // 去掉 +Y 面的两个三角形 → 产生 4 条开放边
  const indices: number[] = Array.from(index.slice(0, index.length - 6));

  // 追加 3 个与已有顶点位置相同的孤立重复顶点
  for (let i = 0; i < 3; i++) {
    positions.push(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]);
  }
  const dupBase = positions.length / 3 - 3;
  // 追加一个索引重复的退化三角形
  indices.push(dupBase, dupBase + 1, dupBase + 1);

  return {
    position: new Float32Array(positions),
    index: new Uint32Array(indices),
  };
}

/** 简化植入物：细长圆柱 + 螺纹截面近似，用于干涉检测演示 */
export function createImplant(radius = 4, length = 60): MeshData {
  return createCylinder(radius, length, 24);
}

/** 骨科手术器械：克氏针 / 导针（细长圆柱近似，R1.5 × 110 mm） */
export function createKirschnerWire(radius = 1.5, length = 110): MeshData {
  return createCylinder(radius, length, 20);
}

/** 骨科手术器械 / 植入物：接骨板近似（长方体钢板 80 × 4 × 16 mm） */
export function createBonePlate(length = 80, thickness = 4, width = 16): MeshData {
  const hx = length / 2;
  const hy = thickness / 2;
  const hz = width / 2;
  const position = new Float32Array([
    -hx, -hy, hz, hx, -hy, hz, hx, hy, hz, -hx, hy, hz,
    hx, -hy, -hz, -hx, -hy, -hz, -hx, hy, -hz, hx, hy, -hz,
  ]);
  const index = new Uint32Array([
    0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7, 5, 0, 3, 5, 3, 6,
    1, 4, 7, 1, 7, 2, 3, 2, 7, 3, 7, 6, 5, 4, 1, 5, 1, 0,
  ]);
  return { position, index };
}

export const SAMPLES: SampleDefinition[] = [
  {
    id: 'box-100',
    name: '立方体 100mm',
    note: '解析解基准：体积 1e6 mm³，可验证测距/测角/截面',
    create: () => createBox(100),
  },
  {
    id: 'sphere-50',
    name: '球体 R50mm',
    note: '曲率与截面基准：理论上任意截面为圆',
    create: () => createSphere(50, 64, 32),
  },
  {
    id: 'cylinder-30x120',
    name: '圆柱 R30×120mm',
    note: '近似测厚基准：径向厚度恒为 60mm',
    create: () => createCylinder(30, 120, 64),
  },
  {
    id: 'implant',
    name: '植入物（螺钉近似）',
    note: '配合骨骼模型演示位置调整与干涉分析',
    create: () => createImplant(4, 60),
  },
  {
    id: 'k-wire',
    name: '手术器械（克氏针）',
    note: 'R1.5×110mm 导针近似，配合 3D Gizmo 演示穿刺路径与干涉',
    create: () => createKirschnerWire(1.5, 110),
  },
  {
    id: 'bone-plate',
    name: '植入物（接骨板）',
    note: '80×4×16mm 钢板近似，用于骨面贴合与干涉分析',
    create: () => createBonePlate(80, 4, 16),
  },
  {
    id: 'flawed-box',
    name: '缺陷立方体',
    note: '含重复顶点、退化三角形与开放边，用于网格检查',
    create: () => createFlawedBox(80),
  },
];

export function findSample(id: string): SampleDefinition | undefined {
  return SAMPLES.find((s) => s.id === id);
}
