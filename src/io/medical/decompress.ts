/**
 * 解压工具。
 *
 * 直接使用浏览器内置的 `DecompressionStream`，不引入 pako / fflate：
 * Chrome 80+ / Edge 80+ 已支持，省掉约 45 KB 依赖，且解压在原生线程执行。
 * 医疗数据里常见的三种包装：
 * - gzip（.nii.gz、.mha.gz）
 * - deflate（zlib 头，MetaImage 的 CompressedData、DICOM 的 Deflated Explicit VR）
 * - deflate-raw（无 zlib 头）
 */
export type Compression = 'gzip' | 'deflate' | 'deflate-raw';

export function isGzip(bytes: Uint8Array): boolean {
  return bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export async function decompress(bytes: Uint8Array, format: Compression): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前浏览器不支持 DecompressionStream，无法解压压缩体数据');
  }
  // TS 5.9 的 TypedArray 泛型让 Blob/Stream 的签名过窄，这里只做类型桥接，运行行为不变
  const blob = new Blob([bytes as unknown as BlobPart]);
  const piped = blob
    .stream()
    .pipeThrough(
      new DecompressionStream(format) as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
    );
  const buffer = await new Response(piped as unknown as ReadableStream).arrayBuffer();
  return new Uint8Array(buffer);
}
