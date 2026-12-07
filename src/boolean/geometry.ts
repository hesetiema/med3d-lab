import { BufferAttribute, BufferGeometry } from 'three';
import type { MeshData } from '@/core/types';
import { computeNormals } from '@/core/mesh/normals';

/**
 * MeshData ↔ BufferGeometry 转换。
 *
 * **必须拷贝数组**，这一点是踩过的坑：
 * `new MeshBVH(geometry)` 默认会就地重排 `geometry.index` 以改善缓存局部性，
 * 如果 BufferAttribute 直接引用 MeshData 的 Uint32Array，
 * 一次干涉检测就会把原模型的索引顺序打乱——表面上一切正常，
 * 但后续所有基于索引的算法（拓扑分析、减面、导出）都会读到被改写的数据。
 * three-bvh-csg 内部用的是 `indirect: true` 所以不会重排，
 * 但我们自己的 BVH 构建会，因此统一在这里拷贝。
 */
export function toBufferGeometry(data: MeshData, copy = true): BufferGeometry {
  const position = copy ? new Float32Array(data.position) : data.position;
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(position, 3));

  // 索引必须存在：three-mesh-bvh 的 bvhcast / three-bvh-csg 的 HalfEdgeMap 都直接读 geometry.index，
  // 非索引网格传进去会在深处抛一个与原因无关的错误。缺索引时补一份恒等索引，语义不变。
  if (data.index) {
    const index = copy ? new Uint32Array(data.index) : data.index;
    geometry.setIndex(new BufferAttribute(index, 1));
  } else {
    const vertexCount = Math.floor(position.length / 3);
    const index = new Uint32Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) index[i] = i;
    geometry.setIndex(new BufferAttribute(index, 1));
  }
  // CSG 的属性列表要求 normal；缺失时按角度加权现算
  const normal = data.normal ? (copy ? new Float32Array(data.normal) : data.normal) : computeNormals(data, 'angle');
  geometry.setAttribute('normal', new BufferAttribute(normal, 3));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * BufferGeometry → MeshData。
 *
 * 结果数组必须是普通 ArrayBuffer 承载：three-bvh-csg 在支持 SharedArrayBuffer
 * 的环境里会把属性数组换成 SAB 视图，直接透传会让下游（Worker transfer、
 * BVH 构建、导出）出现难以定位的行为差异。
 */
export function fromBufferGeometry(geometry: BufferGeometry): MeshData {
  const positionAttr = geometry.getAttribute('position');
  if (!positionAttr) return { position: new Float32Array(0) };

  const position = new Float32Array(positionAttr.array as ArrayLike<number>);
  const indexAttr = geometry.getIndex();
  const index = indexAttr ? new Uint32Array(indexAttr.array as ArrayLike<number>) : undefined;

  // 法线不带走：CSG 输出的法线是逐三角形插值出来的，拓扑焊接后并不准确，
  // 统一交给 ModelManager 按新拓扑重算（角度加权）。
  return { position, index };
}

export function disposeGeometry(geometry: BufferGeometry): void {
  // three-mesh-bvh 与 three-bvh-csg 会往 geometry 上挂缓存字段，类型声明里没有它们
  const cache = geometry as unknown as {
    boundsTree?: { dispose?: () => void } | null;
    halfEdges?: unknown;
  };
  cache.boundsTree?.dispose?.();
  cache.boundsTree = null;
  cache.halfEdges = null;
  geometry.dispose();
}
