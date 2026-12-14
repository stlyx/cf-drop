export const TEXT_UPLOAD_ENCODING_HEADER = 'X-Upload-Encoding';
export const TEXT_UPLOAD_API_MARKER_HEADER = 'X-CF-Drop-Api';

// Target request body size kept comfortably under 100 KB (leaving headroom for HTTP headers).
export const TEXT_UPLOAD_TARGET_CHUNK_BYTES = 90 * 1024;
export const TEXT_UPLOAD_MIN_CHUNK_BYTES = 4 * 1024;
export const TEXT_UPLOAD_MAX_CHUNK_BYTES = 256 * 1024;
export const TEXT_UPLOAD_MAX_CHUNKS = 1000;
export const TEXT_UPLOAD_MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024; // 16 MB
export const TEXT_UPLOAD_MAX_META_BYTES = 64 * 1024; // 64 KB

export type TextUploadEncoding = 'deflate-raw' | 'gzip' | 'deflate' | 'identity';

export interface TextEnvelopeMeta {
  filename?: string;
  note?: string;
  isPublic?: boolean;
}

export function normalizeTextUploadEncoding(raw?: string | null): TextUploadEncoding | null {
  const value = (raw ?? '').trim().toLowerCase();
  if (!value || value === 'identity') return 'identity';
  if (value === 'deflate-raw') return 'deflate-raw';
  if (value === 'gzip' || value === 'x-gzip') return 'gzip';
  if (value === 'deflate') return 'deflate';
  return null;
}

/**
 * Compact binary envelope for single-shot text drops:
 *   [4-byte big-endian uint32 metaJsonByteLength][UTF-8 metadata JSON][raw UTF-8 text bytes]
 * Avoids JSON string escaping inflation (\n, \", \\) on large code/JSON/log payloads.
 */
export function encodeTextEnvelope(meta: TextEnvelopeMeta, textBytes: Uint8Array): Uint8Array {
  const compactMeta: TextEnvelopeMeta = {};
  if (meta.filename !== undefined && meta.filename.trim() !== '') {
    compactMeta.filename = meta.filename;
  }
  if (meta.note !== undefined && meta.note !== '') {
    compactMeta.note = meta.note;
  }
  if (meta.isPublic !== undefined) {
    compactMeta.isPublic = meta.isPublic;
  }

  const metaBytes = new TextEncoder().encode(JSON.stringify(compactMeta));
  if (metaBytes.byteLength > TEXT_UPLOAD_MAX_META_BYTES) {
    throw new Error('Text upload metadata exceeds maximum allowed size');
  }

  const out = new Uint8Array(4 + metaBytes.byteLength + textBytes.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, metaBytes.byteLength, false);
  out.set(metaBytes, 4);
  out.set(textBytes, 4 + metaBytes.byteLength);
  return out;
}

export function decodeTextEnvelope(bytes: Uint8Array): {
  meta: unknown;
  textBytes: Uint8Array;
} {
  if (bytes.byteLength < 4) {
    throw new Error('Malformed text upload envelope');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const metaLen = view.getUint32(0, false);
  if (metaLen > TEXT_UPLOAD_MAX_META_BYTES || 4 + metaLen > bytes.byteLength) {
    throw new Error('Invalid text upload metadata length');
  }

  const metaJsonText = new TextDecoder().decode(bytes.subarray(4, 4 + metaLen));
  let meta: unknown;
  try {
    meta = JSON.parse(metaJsonText);
  } catch {
    throw new Error('Invalid text upload metadata JSON');
  }

  const textBytes = bytes.subarray(4 + metaLen);
  if (textBytes.byteLength === 0) {
    throw new Error('Text content must not be empty');
  }

  return { meta, textBytes };
}
