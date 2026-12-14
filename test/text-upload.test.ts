import { beforeEach, describe, expect, it } from 'vitest';
import {
  decodeTextEnvelope,
  encodeTextEnvelope,
  normalizeTextUploadEncoding,
  TEXT_UPLOAD_API_MARKER_HEADER,
  TEXT_UPLOAD_ENCODING_HEADER,
} from '../shared/text-upload';
import {
  decompressStream,
  PayloadTooLargeError,
  readStreamWithLimit,
} from '../src/lib/r2';
import {
  compressBytesBestEffort,
  getSessionLearnedMaxChunkBytes,
  isRetryableSizeRejection,
  resetSessionLearnedMaxChunkBytes,
  uploadTextWithAdaptiveCompression,
} from '../web/src/lib/text-compressor';

function bytesToStream(bytes: Uint8Array, chunkSize = 1024): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.byteLength; i += chunkSize) {
        controller.enqueue(bytes.subarray(i, Math.min(bytes.byteLength, i + chunkSize)));
      }
      controller.close();
    },
  });
}

describe('Text Upload Compression & Adaptive Chunking', () => {
  beforeEach(() => {
    resetSessionLearnedMaxChunkBytes();
  });

  it('encodes and decodes binary text envelopes cleanly with Unicode and JSON-heavy text', () => {
    const rawText = JSON.stringify({
      title: '中文标题 🚀',
      lines: ['line1\n"quoted"\\slash', 'line2\t\ttabbed'],
    }).repeat(20);
    const textBytes = new TextEncoder().encode(rawText);
    const envelope = encodeTextEnvelope(
      { filename: 'report.json', note: '包含中文与换行\n备注', isPublic: false },
      textBytes
    );

    const decoded = decodeTextEnvelope(envelope);
    expect(decoded.meta).toEqual({
      filename: 'report.json',
      note: '包含中文与换行\n备注',
      isPublic: false,
    });
    expect(new TextDecoder().decode(decoded.textBytes)).toBe(rawText);
  });

  it('rejects malformed envelopes and normalizes encoding headers accurately', () => {
    expect(() => decodeTextEnvelope(new Uint8Array([0, 1]))).toThrow();
    expect(() => decodeTextEnvelope(new Uint8Array([0, 0, 0, 10, 123, 125]))).toThrow();
    // Empty text payload after valid metadata
    const emptyTextEnv = new Uint8Array([0, 0, 0, 2, 123, 125]);
    expect(() => decodeTextEnvelope(emptyTextEnv)).toThrow();

    expect(normalizeTextUploadEncoding(undefined)).toBe('identity');
    expect(normalizeTextUploadEncoding('  ')).toBe('identity');
    expect(normalizeTextUploadEncoding('DEFLATE-RAW')).toBe('deflate-raw');
    expect(normalizeTextUploadEncoding('gzip')).toBe('gzip');
    expect(normalizeTextUploadEncoding('x-gzip')).toBe('gzip');
    expect(normalizeTextUploadEncoding('deflate')).toBe('deflate');
    expect(normalizeTextUploadEncoding('br')).toBeNull();
    expect(normalizeTextUploadEncoding('unknown')).toBeNull();
  });

  it('compresses compressible text heavily and round-trips through decompressStream + readStreamWithLimit', async () => {
    const original = `# Heading\n${'- bullet item with repeated markdown content and code `const x = 1;`\n'.repeat(1500)}`;
    const rawBytes = new TextEncoder().encode(original);
    const { bytes: compressed, encoding } = await compressBytesBestEffort(rawBytes);

    expect(encoding).toBe('deflate-raw');
    expect(compressed.byteLength).toBeLessThan(rawBytes.byteLength * 0.15);

    const decompressed = await readStreamWithLimit(
      decompressStream(bytesToStream(compressed, 256), encoding),
      rawBytes.byteLength
    );
    expect(new TextDecoder().decode(decompressed)).toBe(original);

    // Enforces zip-bomb / decompressed size ceiling immediately
    await expect(
      readStreamWithLimit(
        decompressStream(bytesToStream(compressed, 256), encoding),
        1024
      )
    ).rejects.toBeInstanceOf(PayloadTooLargeError);
  });

  it('distinguishes proxy 403/413/network rejections from Worker API 403 errors', () => {
    // Upstream intranet proxy 403 (no X-CF-Drop-Api marker) -> retryable
    expect(isRetryableSizeRejection(403, false)).toBe(true);
    // Worker app 403 (e.g. anon quota exhausted, has X-CF-Drop-Api: 1) -> NOT retryable
    expect(isRetryableSizeRejection(403, true)).toBe(false);
    // Explicit 413 -> retryable regardless
    expect(isRetryableSizeRejection(413, false)).toBe(true);
    expect(isRetryableSizeRejection(413, true)).toBe(true);
    // Network error / TCP reset -> retryable
    expect(isRetryableSizeRejection(null, false)).toBe(true);
    // Worker 400 / 401 -> NOT retryable
    expect(isRetryableSizeRejection(400, true)).toBe(false);
    expect(isRetryableSizeRejection(401, true)).toBe(false);
  });

  it('sends compressed single-shot request when body fits below threshold', async () => {
    const sampleText = `{"hello":"world","payload":"${'abcdef0123456789'.repeat(2000)}"}`;
    const calls: Array<{ url: string; contentType: string | null; encoding: string | null; size: number }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      const body = init?.body as Uint8Array;
      calls.push({
        url,
        contentType: headers.get('content-type'),
        encoding: headers.get(TEXT_UPLOAD_ENCODING_HEADER),
        size: body.byteLength,
      });

      const decompressed = await readStreamWithLimit(
        decompressStream(bytesToStream(body), 'deflate-raw'),
        1024 * 1024
      );
      const decoded = decodeTextEnvelope(decompressed);
      expect(new TextDecoder().decode(decoded.textBytes)).toBe(sampleText);

      return new Response(
        JSON.stringify({
          ok: true,
          recordId: 'rec_1',
          fileId: 'file_1',
          slug: 'abc123',
          sizeBytes: decoded.textBytes.byteLength,
        }),
        { status: 200, headers: { [TEXT_UPLOAD_API_MARKER_HEADER]: '1' } }
      );
    };

    const res = await uploadTextWithAdaptiveCompression(
      { text: sampleText, filename: 'data.json', note: 'memo', isPublic: true },
      { fetchImpl: mockFetch }
    );

    expect(res.slug).toBe('abc123');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/api/upload/text');
    expect(calls[0].contentType).toBe('application/octet-stream');
    expect(calls[0].encoding).toBe('deflate-raw');
    expect(calls[0].size).toBeLessThan(2048);
  });

  it('adaptively halves chunk size when an intranet proxy rejects oversized bodies with 403', async () => {
    // High-entropy random ASCII so compressed payload is ~45 KB (below 90 KB default single-shot
    // threshold, but above the simulated 12 KB corporate proxy 403 limit).
    const randomBytes = new Uint8Array(45_000);
    crypto.getRandomValues(randomBytes);
    const largeText = Buffer.from(randomBytes).toString('base64');

    const PROXY_LIMIT_BYTES = 12 * 1024; // Simulate unknown 12 KB intranet 403 limit
    const storedChunks = new Map<number, Uint8Array>();
    let rejectedCount = 0;
    let learnedLimit: number | null = null;
    let declaredSize = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const rawBody = init?.body;
      const bodyBytes: Uint8Array =
        rawBody instanceof Uint8Array
          ? new Uint8Array(rawBody)
          : typeof rawBody === 'string'
            ? new TextEncoder().encode(rawBody)
            : new Uint8Array(0);

      // Intranet proxy blocks any request body > 12 KB with plain HTML 403 (no X-CF-Drop-Api header)
      if (bodyBytes.byteLength > PROXY_LIMIT_BYTES) {
        rejectedCount += 1;
        return new Response('<html>403 Blocked by Corporate Proxy</html>', {
          status: 403,
          headers: { 'Content-Type': 'text/html' },
        });
      }

      if (url === '/api/upload/text/init') {
        const json = JSON.parse(new TextDecoder().decode(bodyBytes)) as { sizeBytes: number };
        declaredSize = json.sizeBytes;
        return new Response(
          JSON.stringify({
            recordId: 'rec_chunked',
            fileId: 'file_chunked',
            slug: 'chunked1',
            uploadToken: 'tok_123',
          }),
          { status: 200, headers: { [TEXT_UPLOAD_API_MARKER_HEADER]: '1' } }
        );
      }

      if (url.startsWith('/api/upload/text/chunk')) {
        const parsed = new URL(url, 'http://localhost');
        const seq = Number(parsed.searchParams.get('seq'));
        storedChunks.set(seq, bodyBytes.slice());
        return new Response(
          JSON.stringify({ ok: true, seq, sizeBytes: bodyBytes.byteLength }),
          { status: 200, headers: { [TEXT_UPLOAD_API_MARKER_HEADER]: '1' } }
        );
      }

      if (url === '/api/upload/text/complete') {
        const json = JSON.parse(new TextDecoder().decode(bodyBytes)) as {
          chunkCount: number;
          encoding: 'deflate-raw' | 'gzip' | 'deflate' | 'identity';
        };
        const ordered: Uint8Array[] = [];
        let totalLen = 0;
        for (let i = 0; i < json.chunkCount; i++) {
          const part = storedChunks.get(i);
          expect(part).toBeDefined();
          ordered.push(part!);
          totalLen += part!.byteLength;
        }
        const merged = new Uint8Array(totalLen);
        let offset = 0;
        for (const p of ordered) {
          merged.set(p, offset);
          offset += p.byteLength;
        }
        const restored = await readStreamWithLimit(
          decompressStream(bytesToStream(merged), json.encoding),
          declaredSize
        );
        expect(new TextDecoder().decode(restored)).toBe(largeText);

        return new Response(
          JSON.stringify({
            ok: true,
            recordId: 'rec_chunked',
            fileId: 'file_chunked',
            slug: 'chunked1',
            sizeBytes: restored.byteLength,
          }),
          { status: 200, headers: { [TEXT_UPLOAD_API_MARKER_HEADER]: '1' } }
        );
      }

      throw new Error(`Unexpected URL: ${url}`);
    };

    const result = await uploadTextWithAdaptiveCompression(
      { text: largeText, filename: 'big.log' },
      {
        fetchImpl: mockFetch,
        onChunkLimitLearned: (limit) => {
          learnedLimit = limit;
        },
      }
    );

    expect(result.slug).toBe('chunked1');
    expect(result.sizeBytes).toBe(new TextEncoder().encode(largeText).byteLength);
    expect(rejectedCount).toBeGreaterThan(0);
    expect(learnedLimit).not.toBeNull();
    expect(learnedLimit!).toBeLessThanOrEqual(PROXY_LIMIT_BYTES);
    expect(getSessionLearnedMaxChunkBytes()).toBeLessThanOrEqual(PROXY_LIMIT_BYTES);
    expect(storedChunks.size).toBeGreaterThan(2);
    for (const chunk of storedChunks.values()) {
      expect(chunk.byteLength).toBeLessThanOrEqual(PROXY_LIMIT_BYTES);
    }
  });

  it('does NOT retry or chunk when the Worker itself returns 403 with X-CF-Drop-Api marker', async () => {
    const text = 'x'.repeat(20_000);
    let callCount = 0;
    const mockFetch: typeof fetch = async () => {
      callCount += 1;
      return new Response(JSON.stringify({ error: 'Anonymous upload is disabled or exhausted' }), {
        status: 403,
        headers: {
          'Content-Type': 'application/json',
          [TEXT_UPLOAD_API_MARKER_HEADER]: '1',
        },
      });
    };

    await expect(
      uploadTextWithAdaptiveCompression({ text }, { fetchImpl: mockFetch })
    ).rejects.toThrow('Anonymous upload is disabled or exhausted');
    expect(callCount).toBe(1);
  });

  it('aborts pending chunked upload when complete or chunk fails permanently', async () => {
    // High-entropy random text > 20 KB so chunked path triggers with small initialMaxChunkBytes
    const randomBytes = new Uint8Array(18_000);
    crypto.getRandomValues(randomBytes);
    const text = Buffer.from(randomBytes).toString('base64');

    let abortCalled = false;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/upload/text/init') {
        return new Response(
          JSON.stringify({
            recordId: 'rec_abort',
            fileId: 'file_abort',
            slug: 'aborted',
            uploadToken: 'tok_abort',
          }),
          { status: 200, headers: { [TEXT_UPLOAD_API_MARKER_HEADER]: '1' } }
        );
      }
      if (url.startsWith('/api/upload/text/chunk')) {
        return new Response(JSON.stringify({ error: 'Unauthorized upload token' }), {
          status: 401,
          headers: {
            'Content-Type': 'application/json',
            [TEXT_UPLOAD_API_MARKER_HEADER]: '1',
          },
        });
      }
      if (url === '/api/upload/abort') {
        abortCalled = true;
        return new Response(JSON.stringify({ ok: true, deleted: true }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    await expect(
      uploadTextWithAdaptiveCompression(
        { text },
        { fetchImpl: mockFetch, initialMaxChunkBytes: 8 * 1024 }
      )
    ).rejects.toThrow('Unauthorized upload token');
    expect(abortCalled).toBe(true);
  });
});
