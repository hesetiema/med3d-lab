/**
 * GL 资源探针（开发期泄漏回归用）。
 *
 * 为什么不能只看 `renderer.info.memory`：
 * - 它只统计 three 自己记账的 geometry / texture。`WebGLAttributes` 里被
 *   `setAttribute` 顶替掉的旧缓冲、binding state 的 VAO、render target 的
 *   framebuffer 都不在计数里。
 * - 它统计的是"three 认为还活着的对象"，而不是"驱动里还活着的对象"。
 *
 * 所以这里直接在 WebGL 上下文上把成对的 create / delete 方法包一层，
 * 用一个集合记录存活对象：create 时加入、delete 时移除。这样统计口径是
 * **驱动视角**，与 three 的实现细节无关。
 *
 * ⚠️ 探针用强引用集合（Set）持有 GL 对象。这是有意的：一旦对象被 GC，
 * 泄漏就检测不出来了；代价是探针自身会留住泄漏对象（只在开发期、只在
 * 跑回归时安装，用完必须 `restore()`）。
 */

export type GlResourceKind =
  | 'buffer'
  | 'texture'
  | 'program'
  | 'shader'
  | 'framebuffer'
  | 'renderbuffer'
  | 'vertexArray';

export type GlResourceCounts = Record<GlResourceKind, number>;

export interface GlResourceTotals {
  created: number;
  deleted: number;
}

export interface GlResourceSnapshot {
  /** 当前存活（已 create 未 delete）的对象数 */
  live: GlResourceCounts;
  /** 累计创建 / 删除次数；created − deleted 应当等于 live */
  totals: Record<GlResourceKind, GlResourceTotals>;
}

export interface GlResourceProbe {
  snapshot(): GlResourceSnapshot;
  /** 卸载探针，把上下文方法还原成原始实现 */
  restore(): void;
  readonly installed: boolean;
}

const KIND_METHODS: Record<GlResourceKind, readonly [create: string, remove: string]> = {
  buffer: ['createBuffer', 'deleteBuffer'],
  texture: ['createTexture', 'deleteTexture'],
  program: ['createProgram', 'deleteProgram'],
  shader: ['createShader', 'deleteShader'],
  framebuffer: ['createFramebuffer', 'deleteFramebuffer'],
  renderbuffer: ['createRenderbuffer', 'deleteRenderbuffer'],
  vertexArray: ['createVertexArray', 'deleteVertexArray'],
};

export const GL_RESOURCE_KINDS = Object.keys(KIND_METHODS) as GlResourceKind[];

/** 只关心"有 create 就有 delete"的方法对；WebGL1 没有 VAO，自动跳过 */
interface PatchableContext {
  [method: string]: unknown;
}

function emptyCounts(): GlResourceCounts {
  return {
    buffer: 0,
    texture: 0,
    program: 0,
    shader: 0,
    framebuffer: 0,
    renderbuffer: 0,
    vertexArray: 0,
  };
}

/**
 * 在给定的 WebGL 上下文上安装探针。
 *
 * @param gl `renderer.getContext()` 的返回值
 */
export function installGlResourceProbe(gl: PatchableContext): GlResourceProbe {
  const live = new Map<GlResourceKind, Set<unknown>>();
  const totals = new Map<GlResourceKind, GlResourceTotals>();
  const originals = new Map<string, unknown>();
  const kinds: GlResourceKind[] = [];

  for (const kind of GL_RESOURCE_KINDS) {
    const [createName, deleteName] = KIND_METHODS[kind];
    const create = gl[createName];
    const remove = gl[deleteName];
    // WebGL1 缺 createVertexArray / deleteVertexArray：跳过而不是抛错
    if (typeof create !== 'function' || typeof remove !== 'function') continue;

    kinds.push(kind);
    live.set(kind, new Set());
    totals.set(kind, { created: 0, deleted: 0 });
    originals.set(createName, create);
    originals.set(deleteName, remove);

    const createFn = create as (...args: unknown[]) => unknown;
    const removeFn = remove as (...args: unknown[]) => unknown;

    gl[createName] = function patchedCreate(this: unknown, ...args: unknown[]): unknown {
      const handle = createFn.apply(this, args);
      if (handle) {
        live.get(kind)!.add(handle);
        totals.get(kind)!.created += 1;
      }
      return handle;
    };

    gl[deleteName] = function patchedDelete(this: unknown, ...args: unknown[]): unknown {
      const handle = args[0];
      // 只有真正属于本探针统计过的对象才计数：外部传入的 handle 不该让计数变负
      if (handle && live.get(kind)!.delete(handle)) totals.get(kind)!.deleted += 1;
      return removeFn.apply(this, args);
    };
  }

  let installed = true;

  return {
    get installed() {
      return installed;
    },
    snapshot(): GlResourceSnapshot {
      const liveCounts = emptyCounts();
      const totalCounts = {} as Record<GlResourceKind, GlResourceTotals>;
      for (const kind of GL_RESOURCE_KINDS) {
        liveCounts[kind] = live.get(kind)?.size ?? 0;
        const t = totals.get(kind);
        totalCounts[kind] = { created: t?.created ?? 0, deleted: t?.deleted ?? 0 };
      }
      return { live: liveCounts, totals: totalCounts };
    },
    restore(): void {
      if (!installed) return;
      for (const [name, original] of originals) gl[name] = original;
      originals.clear();
      for (const set of live.values()) set.clear();
      live.clear();
      installed = false;
    },
  };
}
