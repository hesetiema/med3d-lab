import type { MeshData, Vec3 } from '../types';

/**
 * 刚体变换（平移 + 绕 Y 轴旋转），与引擎层 ModelManager 的变换语义一致。
 *
 * 为什么需要它：布尔运算与干涉检测都必须在**同一个坐标系**下进行，
 * 而模型的顶点存的是局部坐标、位移/旋转存在 Mesh 上。
 * 与其让 CSG 层去理解 Object3D 的矩阵，不如在这里把变换烘进顶点，
 * 得到"世界坐标 MeshData"——这样 core/boolean 层永远只处理纯数组。
 */
export interface RigidTransform {
  position: Vec3;
  /** 绕 Y 轴旋转角度，度；与 THREE 的 rotation.y 同向 */
  rotationYDeg: number;
}

/**
 * 把刚体变换应用到网格顶点，返回新的 MeshData（不修改输入）。
 *
 * 绕 Y 轴旋转矩阵与 THREE.Matrix4.makeRotationY 一致：
 *   x' =  x·cosθ + z·sinθ
 *   z' = -x·sinθ + z·cosθ
 * 索引与法线保持不变——刚体变换不改变拓扑，绕向也不变，
 * 法线留空由下游重算（computeNormals 已是角度加权）。
 */
export function applyRigidTransform(mesh: MeshData, transform: RigidTransform): MeshData {
  const { position, index } = mesh;
  const theta = (transform.rotationYDeg * Math.PI) / 180;
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  const [tx, ty, tz] = transform.position;

  const out = new Float32Array(position.length);
  for (let i = 0; i < position.length; i += 3) {
    const x = position[i];
    const y = position[i + 1];
    const z = position[i + 2];
    out[i] = x * cos + z * sin + tx;
    out[i + 1] = y + ty;
    out[i + 2] = -x * sin + z * cos + tz;
  }

  // 法线只旋转不平移；缩放恒为 1 因此无需归一化
  let normal: Float32Array | undefined;
  if (mesh.normal) {
    normal = new Float32Array(mesh.normal.length);
    for (let i = 0; i < mesh.normal.length; i += 3) {
      const x = mesh.normal[i];
      const y = mesh.normal[i + 1];
      const z = mesh.normal[i + 2];
      normal[i] = x * cos + z * sin;
      normal[i + 1] = y;
      normal[i + 2] = -x * sin + z * cos;
    }
  }

  return { position: out, index, normal };
}

/** 两个变换的复合：先应用 inner，再应用 outer */
export function composeTransform(outer: RigidTransform, inner: RigidTransform): RigidTransform {
  const theta = (outer.rotationYDeg * Math.PI) / 180;
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  const [ix, iy, iz] = inner.position;
  return {
    position: [
      ix * cos + iz * sin + outer.position[0],
      iy + outer.position[1],
      -ix * sin + iz * cos + outer.position[2],
    ],
    rotationYDeg: outer.rotationYDeg + inner.rotationYDeg,
  };
}
