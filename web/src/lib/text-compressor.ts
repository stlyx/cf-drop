import {
  ADMIN_CSRF_HEADER,
  ADMIN_CSRF_VALUE,
} from '@shared/schemas';
import {
  encodeTextEnvelope,
  TEXT_UPLOAD_API_MARKER_HEADER,
  TEXT_UPLOAD_ENCODING_HEADER,
  TEXT_UPLOAD_MIN_CHUNK_BYTES,
  TEXT_UPLOAD_TARGET_CHUNK_BYTES,
  type TextEnvelopeMeta,
  type TextUploadEncoding,
} from '@shared/text-upload';

export interface CompressedPayload {
  bytes: Uint8Array<ArrayBuffer>;
  encoding: TextUploadEncoding;
}

function toArrayBufferUint8Array(input: Uint8Array): Uint8Array<ArrayBuffer> {
  if (input.buffer instanceof ArrayBuffer && input.byteOffset === 0 && input.byteLength === input.buffer.byteLength) {
    return input as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(new ArrayBuffer(input.byteLength));
  copy.set(input);
  return copy;
}

async function compressWithNativeStream(
  raw: Uint8Array,
  format: 'deflate-raw' | 'gzip'
): Promise<Uint8Array<ArrayBuffer>> {
  const cs = new CompressionStream(format);
  const writer = cs.writable.getWriter();
  const payload = toArrayBufferUint8Array(raw);
  const writePromise = writer.write(payload).then(() => writer.close());
  const readPromise = new Response(cs.readable).arrayBuffer();
  const [, compressedBuf] = await Promise.all([writePromise, readPromise]);
  return new Uint8Array(compressedBuf);
}

/**
 * Compresses raw bytes with native `CompressionStream('deflate-raw')` (falling back
 * to `fflate` level 9 if CompressionStream is unavailable), returning `identity` if
 * compression does not reduce size.
 */
export async function compressBytesBestEffort(raw: Uint8Array): Promise<CompressedPayload> {
  if (raw.byteLength === 0) {
    return { bytes: toArrayBufferUint8Array(raw), encoding: 'identity' };
  }

  let compressed: Uint8Array<ArrayBuffer> | null = null;
  if (typeof CompressionStream !== 'undefined') {
    try {
      compressed = await compressWithNativeStream(raw, 'deflate-raw');
    } catch {
      compressed = null;
    }
  }

  if (!compressed) {
    try {
      const { deflateSync } = await import('fflate');
      compressed = toArrayBufferUint8Array(deflateSync(raw, { level: 9, mem: 8 }));
    } catch {
      compressed = null;
    }
  }

  if (compressed && compressed.byteLength < raw.byteLength) {
    return { bytes: compressed, encoding: 'deflate-raw' };
  }
  return { bytes: toArrayBufferUint8Array(raw), encoding: 'identity' };
}

/**
 * Distinguishes upstream proxy / WAF / intranet gateway body-size rejections
 * (e.g., 413, proxy-generated 403 without `X-CF-Drop-Api: 1`, 502/504, or TCP reset)
 * from genuine Worker application errors (which always include `X-CF-Drop-Api: 1`).
 */
export function isRetryableSizeRejection(
  status: number | null,
  hasAppMarker: boolean
): boolean {
  if (status === null) {
    // Network error (e.g. proxy closed / reset connection on oversized upload)
    return true;
  }
  if (status === 413) {
    return true;
  }
  if (hasAppMarker) {
    return false;
  }
  return (
    status === 400 ||
    status === 403 ||
    status === 408 ||
    status === 414 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

export interface AdaptiveTextUploadProgress {
  loadedBytes: number;
  totalBytes: number;
  percent: number;
  currentLabel: string;
}

export interface AdaptiveTextUploadResult {
  recordId: string;
  fileId: string;
  slug: string;
  sizeBytes: number;
}

export interface AdaptiveTextUploadDeps {
  fetchImpl?: typeof fetch;
  initialMaxChunkBytes?: number;
  minChunkBytes?: number;
  registerBeforeUnload?: (handler: () => void) => () => void;
  sendAbortBeacon?: (recordId: string, uploadToken: string) => void;
  onChunkLimitLearned?: (chunkBytes: number) => void;
}

let sessionLearnedMaxChunkBytes = TEXT_UPLOAD_TARGET_CHUNK_BYTES;

export function getSessionLearnedMaxChunkBytes(): number {
  return sessionLearnedMaxChunkBytes;
}

export function resetSessionLearnedMaxChunkBytes(): void {
  sessionLearnedMaxChunkBytes = TEXT_UPLOAD_TARGET_CHUNK_BYTES;
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === 'AbortError'
    : err instanceof Error && err.name === 'AbortError';
}

async function readErrorMessage(res: Response, fallback: string): Promise<string> {
  const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
  if (errJson?.error) return errJson.error;
  return `${fallback} (${res.status})`;
}

async function trySendSingleShot(
  fetchImpl: typeof fetch,
  opts: {
    text: string;
    textBytes: Uint8Array;
    meta: TextEnvelopeMeta;
    maxSingleShotBytes: number;
    minChunkBytes: number;
    signal?: AbortSignal;
  }
): Promise<
  | { kind: 'ok'; result: AdaptiveTextUploadResult }
  | { kind: 'too_large'; suggestedChunkBytes: number }
> {
  const rawEnvelope = encodeTextEnvelope(opts.meta, opts.textBytes);
  const compressedEnvelope = await compressBytesBestEffort(rawEnvelope);

  const plainJsonPayload: Record<string, unknown> = { text: opts.text };
  if (opts.meta.filename !== undefined) plainJsonPayload.filename = opts.meta.filename;
  if (opts.meta.note !== undefined) plainJsonPayload.note = opts.meta.note;
  if (opts.meta.isPublic !== undefined) plainJsonPayload.isPublic = opts.meta.isPublic;
  const plainJsonBytes = toArrayBufferUint8Array(
    new TextEncoder().encode(JSON.stringify(plainJsonPayload))
  );

  const usePlainJson = plainJsonBytes.byteLength <= compressedEnvelope.bytes.byteLength;
  const bodyBytes = usePlainJson ? plainJsonBytes : compressedEnvelope.bytes;

  if (bodyBytes.byteLength > opts.maxSingleShotBytes) {
    return {
      kind: 'too_large',
      suggestedChunkBytes: opts.maxSingleShotBytes,
    };
  }

  const headers: Record<string, string> = {
    [ADMIN_CSRF_HEADER]: ADMIN_CSRF_VALUE,
    'Content-Type': usePlainJson ? 'application/json' : 'application/octet-stream',
  };
  if (!usePlainJson && compressedEnvelope.encoding !== 'identity') {
    headers[TEXT_UPLOAD_ENCODING_HEADER] = compressedEnvelope.encoding;
  }

  let res: Response;
  try {
    res = await fetchImpl('/api/upload/text', {
      method: 'POST',
      credentials: 'include',
      signal: opts.signal,
      headers,
      body: bodyBytes,
    });
  } catch (err) {
    if (isAbortError(err)) throw err;
    if (bodyBytes.byteLength > opts.minChunkBytes && isRetryableSizeRejection(null, false)) {
      return {
        kind: 'too_large',
        suggestedChunkBytes: Math.max(opts.minChunkBytes, Math.floor(bodyBytes.byteLength / 2)),
      };
    }
    throw err;
  }

  if (res.ok) {
    const data = (await res.json()) as AdaptiveTextUploadResult;
    return { kind: 'ok', result: data };
  }

  const hasAppMarker = res.headers.get(TEXT_UPLOAD_API_MARKER_HEADER) === '1';
  if (
    bodyBytes.byteLength > opts.minChunkBytes &&
    isRetryableSizeRejection(res.status, hasAppMarker)
  ) {
    return {
      kind: 'too_large',
      suggestedChunkBytes: Math.max(opts.minChunkBytes, Math.floor(bodyBytes.byteLength / 2)),
    };
  }

  throw new Error(await readErrorMessage(res, '文本保存失败'));
}

export async function uploadTextWithAdaptiveCompression(
  opts: {
    text: string;
    filename?: string;
    note?: string;
    isPublic?: boolean;
    signal?: AbortSignal;
    onProgress?: (progress: AdaptiveTextUploadProgress) => void;
  },
  deps: AdaptiveTextUploadDeps = {}
): Promise<AdaptiveTextUploadResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const initialMaxChunkBytes = Math.max(
    deps.minChunkBytes ?? TEXT_UPLOAD_MIN_CHUNK_BYTES,
    deps.initialMaxChunkBytes ?? sessionLearnedMaxChunkBytes
  );
  const minChunkBytes = deps.minChunkBytes ?? TEXT_UPLOAD_MIN_CHUNK_BYTES;
  const textBytes = new TextEncoder().encode(opts.text);
  const meta: TextEnvelopeMeta = {
    filename: opts.filename,
    note: opts.note,
    isPublic: opts.isPublic,
  };

  // Fast path: attempt a single compressed request when payload fits within target limit.
  const singleShot = await trySendSingleShot(fetchImpl, {
    text: opts.text,
    textBytes,
    meta,
    maxSingleShotBytes: initialMaxChunkBytes,
    minChunkBytes,
    signal: opts.signal,
  });

  if (singleShot.kind === 'ok') {
    return singleShot.result;
  }

  // Fallback / large-text path: compress raw UTF-8 text once, then send in adaptive chunks.
  const compressedText = await compressBytesBestEffort(textBytes);
  const totalCompressedBytes = compressedText.bytes.byteLength;
  let chunkSize = Math.min(singleShot.suggestedChunkBytes, initialMaxChunkBytes);
  let shrunkDuringUpload = singleShot.suggestedChunkBytes < initialMaxChunkBytes;

  opts.onProgress?.({
    loadedBytes: 0,
    totalBytes: totalCompressedBytes,
    percent: 0,
    currentLabel: '正在初始化压缩分块上传...',
  });

  const initBodyObj: Record<string, unknown> = { sizeBytes: textBytes.byteLength };
  if (opts.filename !== undefined) initBodyObj.filename = opts.filename;
  if (opts.note !== undefined) initBodyObj.note = opts.note;
  if (opts.isPublic !== undefined) initBodyObj.isPublic = opts.isPublic;
  const initJsonBytes = toArrayBufferUint8Array(
    new TextEncoder().encode(JSON.stringify(initBodyObj))
  );
  const initCompressed =
    initJsonBytes.byteLength > 1024 ? await compressBytesBestEffort(initJsonBytes) : null;
  const initUseCompressed =
    initCompressed !== null &&
    initCompressed.encoding !== 'identity' &&
    initCompressed.bytes.byteLength < initJsonBytes.byteLength;

  const initHeaders: Record<string, string> = {
    [ADMIN_CSRF_HEADER]: ADMIN_CSRF_VALUE,
    'Content-Type': 'application/json',
  };
  if (initUseCompressed) {
    initHeaders[TEXT_UPLOAD_ENCODING_HEADER] = initCompressed.encoding;
  }

  const initRes = await fetchImpl('/api/upload/text/init', {
    method: 'POST',
    credentials: 'include',
    signal: opts.signal,
    headers: initHeaders,
    body: initUseCompressed ? initCompressed.bytes : initJsonBytes,
  });

  if (!initRes.ok) {
    throw new Error(await readErrorMessage(initRes, '初始化文本上传失败'));
  }

  const initData = (await initRes.json()) as {
    recordId: string;
    fileId: string;
    slug: string;
    uploadToken: string;
  };
  const { recordId, uploadToken } = initData;

  const sendAbortBeacon =
    deps.sendAbortBeacon ??
    ((recId: string, token: string) => {
      try {
        if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
          const payload = JSON.stringify({ recordId: recId, uploadToken: token });
          navigator.sendBeacon(
            '/api/upload/abort',
            new Blob([payload], { type: 'application/json' })
          );
        }
      } catch {}
    });

  const cleanupBeforeUnload = deps.registerBeforeUnload
    ? deps.registerBeforeUnload(() => sendAbortBeacon(recordId, uploadToken))
    : (() => {
        if (typeof window === 'undefined') return () => {};
        const handler = () => sendAbortBeacon(recordId, uploadToken);
        window.addEventListener('beforeunload', handler);
        return () => window.removeEventListener('beforeunload', handler);
      })();

  try {
    let cursor = 0;
    let seq = 0;

    while (cursor < totalCompressedBytes) {
      if (opts.signal?.aborted) {
        throw new DOMException('Upload aborted', 'AbortError');
      }

      const end = Math.min(totalCompressedBytes, cursor + chunkSize);
      const slice = toArrayBufferUint8Array(compressedText.bytes.subarray(cursor, end));
      const chunkUrl = `/api/upload/text/chunk?recordId=${encodeURIComponent(recordId)}&seq=${seq}`;

      let chunkRes: Response | null = null;
      let chunkNetErr: unknown = null;
      try {
        chunkRes = await fetchImpl(chunkUrl, {
          method: 'POST',
          credentials: 'include',
          signal: opts.signal,
          headers: {
            [ADMIN_CSRF_HEADER]: ADMIN_CSRF_VALUE,
            'X-Upload-Token': uploadToken,
            'Content-Type': 'application/octet-stream',
          },
          body: slice,
        });
      } catch (err) {
        if (isAbortError(err)) throw err;
        chunkNetErr = err;
      }

      if (chunkRes?.ok) {
        if (shrunkDuringUpload) {
          if (!deps.initialMaxChunkBytes) {
            sessionLearnedMaxChunkBytes = Math.min(sessionLearnedMaxChunkBytes, chunkSize);
          }
          deps.onChunkLimitLearned?.(chunkSize);
          shrunkDuringUpload = false;
        }
        cursor = end;
        seq += 1;
        const pct = Math.min(99, Math.round((cursor / totalCompressedBytes) * 100));
        opts.onProgress?.({
          loadedBytes: cursor,
          totalBytes: totalCompressedBytes,
          percent: pct,
          currentLabel: `分块上传中 (${seq})...`,
        });
        continue;
      }

      const status = chunkRes ? chunkRes.status : null;
      const hasAppMarker = chunkRes?.headers.get(TEXT_UPLOAD_API_MARKER_HEADER) === '1';

      if (
        slice.byteLength > minChunkBytes &&
        isRetryableSizeRejection(status, hasAppMarker)
      ) {
        const nextChunkSize = Math.max(minChunkBytes, Math.floor(slice.byteLength / 2));
        if (nextChunkSize < slice.byteLength) {
          chunkSize = nextChunkSize;
          shrunkDuringUpload = true;
          const pct = Math.min(99, Math.round((cursor / totalCompressedBytes) * 100));
          opts.onProgress?.({
            loadedBytes: cursor,
            totalBytes: totalCompressedBytes,
            percent: pct,
            currentLabel: `请求受限，缩小分块至 ${Math.round(chunkSize / 1024)} KB 重试...`,
          });
          continue;
        }
      }

      if (chunkRes) {
        throw new Error(await readErrorMessage(chunkRes, `文本分块 #${seq + 1} 上传失败`));
      }
      throw chunkNetErr instanceof Error ? chunkNetErr : new Error('文本分块上传网络错误');
    }

    opts.onProgress?.({
      loadedBytes: totalCompressedBytes,
      totalBytes: totalCompressedBytes,
      percent: 99,
      currentLabel: '正在服务端解压并保存...',
    });

    const completeRes = await fetchImpl('/api/upload/text/complete', {
      method: 'POST',
      credentials: 'include',
      signal: opts.signal,
      headers: {
        [ADMIN_CSRF_HEADER]: ADMIN_CSRF_VALUE,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        recordId,
        uploadToken,
        chunkCount: seq,
        encoding: compressedText.encoding,
      }),
    });

    if (!completeRes.ok) {
      throw new Error(await readErrorMessage(completeRes, '合并文本分块失败'));
    }

    const completeData = (await completeRes.json()) as AdaptiveTextUploadResult;
    opts.onProgress?.({
      loadedBytes: totalCompressedBytes,
      totalBytes: totalCompressedBytes,
      percent: 100,
      currentLabel: '保存完成',
    });
    return completeData;
  } catch (err) {
    await fetchImpl('/api/upload/abort', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        [ADMIN_CSRF_HEADER]: ADMIN_CSRF_VALUE,
      },
      body: JSON.stringify({ recordId, uploadToken }),
    }).catch(() => {});
    throw err;
  } finally {
    cleanupBeforeUnload();
  }
}
