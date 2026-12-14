import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { expect, test } from '@playwright/test';

const ADMIN_PASSWORD = 'test-admin-password';
const BASE_URL = 'http://127.0.0.1:8787';

async function loginAsAdmin(page: import('@playwright/test').Page) {
  await page.goto(BASE_URL);
  await page.getByTestId('welcome-login-button').click();
  await page.getByTestId('login-password-input').fill(ADMIN_PASSWORD);
  await page.getByTestId('login-submit-button').click();
  await expect(page.getByTestId('admin-dashboard')).toBeVisible();
}

async function deleteRecordBySlug(
  request: import('@playwright/test').APIRequestContext,
  slug: string
) {
  const listRes = await request.get(`${BASE_URL}/api/admin/records?q=${encodeURIComponent(slug)}`, {
    headers: { 'X-Password': ADMIN_PASSWORD },
  });
  if (!listRes.ok()) return;
  const listJson = (await listRes.json()) as { items: Array<{ id: string; slug: string }> };
  const match = listJson.items.find((i) => i.slug === slug);
  if (match) {
    await request.delete(`${BASE_URL}/api/admin/records/${match.id}`, {
      headers: { 'X-Password': ADMIN_PASSWORD },
    });
  }
}

test.describe('Text Upload Compression & Adaptive Chunking', () => {
  test('compresses text drop heavily on single-shot upload and restores exact UTF-8 content', async ({
    page,
    request,
  }) => {
    await loginAsAdmin(page);

    const line =
      '{"key": "value with \\"quotes\\" and \\\\ slashes", "items": [1, 2, 3, 4, 5], "desc": "repeated payload for compression benchmark 0123456789abcdef"} '.repeat(
        3
      );
    const repeatedText = `# 中文压缩测试\n\`\`\`json\n${`${line}\n`.repeat(480)}\`\`\`\n`;
    const rawByteLength = Buffer.byteLength(repeatedText, 'utf8');
    expect(rawByteLength).toBeGreaterThan(200_000);

    let capturedBodySize = 0;
    let capturedEncoding: string | null = null;
    page.on('request', (req) => {
      if (req.url().endsWith('/api/upload/text') && req.method() === 'POST') {
        capturedBodySize = req.postDataBuffer()?.byteLength ?? 0;
        capturedEncoding = req.headers()['x-upload-encoding'] ?? null;
      }
    });

    await page.getByTestId('tab-text').click();
    await expect(page.getByTestId('text-body-input')).toBeVisible();
    await page.getByTestId('text-filename-input').fill('compressed-note.md');
    await page.getByTestId('text-body-input').fill(repeatedText);
    await page.getByTestId('drop-note-input').fill('压缩备注中文');
    await page.getByTestId('submit-upload-button').click();

    await expect(page.getByTestId('upload-result-card')).toBeVisible({ timeout: 20_000 });
    const slug = ((await page.getByTestId('upload-result-slug').textContent()) ?? '')
      .trim()
      .replace('/f/', '');

    try {
      expect(capturedEncoding).toBe('deflate-raw');
      expect(capturedBodySize).toBeGreaterThan(0);
      expect(capturedBodySize).toBeLessThan(10 * 1024); // >200KB text compressed to <10KB

      const rawRes = await request.get(`${BASE_URL}/f/${slug}?raw=1`);
      expect(rawRes.status()).toBe(200);
      expect(await rawRes.text()).toBe(repeatedText);
    } finally {
      await deleteRecordBySlug(request, slug);
    }
  });

  test('auto-chunks and halves chunk size when intranet proxy returns 403 on bodies > 16KB', async ({
    page,
    request,
  }) => {
    await loginAsAdmin(page);

    // High-entropy random base64 text (~50KB compressed, under 90KB single-shot threshold
    // so the first single-shot request hits the simulated 16KB intranet 403 gate).
    const highEntropyText = randomBytes(38_000).toString('base64');
    const PROXY_LIMIT = 16 * 1024;
    let proxy403Count = 0;
    const acceptedChunkSizes: number[] = [];

    await page.route('**/api/upload/text**', async (route) => {
      const req = route.request();
      const bodyLen = req.postDataBuffer()?.byteLength ?? 0;
      if (bodyLen > PROXY_LIMIT) {
        proxy403Count += 1;
        await route.fulfill({
          status: 403,
          contentType: 'text/html',
          body: '<html><body>403 Request Body Exceeds Intranet Gateway Limit</body></html>',
        });
        return;
      }
      if (req.url().includes('/api/upload/text/chunk')) {
        acceptedChunkSizes.push(bodyLen);
      }
      await route.continue();
    });

    await page.getByTestId('tab-text').click();
    await page.getByTestId('text-filename-input').fill('intranet-403.txt');
    await page.getByTestId('text-body-input').fill(highEntropyText);
    await page.getByTestId('submit-upload-button').click();

    await expect(page.getByTestId('upload-result-card')).toBeVisible({ timeout: 25_000 });
    const slug = ((await page.getByTestId('upload-result-slug').textContent()) ?? '')
      .trim()
      .replace('/f/', '');

    try {
      expect(proxy403Count).toBeGreaterThan(0);
      expect(acceptedChunkSizes.length).toBeGreaterThan(2);
      for (const sz of acceptedChunkSizes) {
        expect(sz).toBeLessThanOrEqual(PROXY_LIMIT);
      }

      const rawRes = await request.get(`${BASE_URL}/f/${slug}?raw=1`);
      expect(rawRes.status()).toBe(200);
      expect(await rawRes.text()).toBe(highEntropyText);

      // Verify zero temp chunk orphans remain in R2
      const scanRes = await request.post(`${BASE_URL}/api/admin/reconcile`, {
        headers: { 'X-Password': ADMIN_PASSWORD },
        data: { mode: 'scan' },
      });
      expect(scanRes.status()).toBe(200);
      const scanJson = (await scanRes.json()) as {
        report: { orphanKeys: Array<{ key: string }> };
      };
      const tmpOrphans = scanJson.report.orphanKeys.filter((o) =>
        o.key.startsWith('_tmp/text-uploads/')
      );
      expect(tmpOrphans).toHaveLength(0);
    } finally {
      await page.unroute('**/api/upload/text**');
      await deleteRecordBySlug(request, slug);
    }
  });

  test('automatically uses <100KB chunks when compressed text exceeds 90KB threshold', async ({
    page,
    request,
  }) => {
    await loginAsAdmin(page);

    // ~115KB compressed payload -> exceeds 90KB target, goes straight to chunked mode
    const hugeEntropyText = randomBytes(115_000).toString('base64');
    const observedSizes: number[] = [];
    let singleShotCalled = false;

    page.on('request', (req) => {
      if (req.url().endsWith('/api/upload/text') && req.method() === 'POST') {
        singleShotCalled = true;
      }
      if (req.url().includes('/api/upload/text/')) {
        observedSizes.push(req.postDataBuffer()?.byteLength ?? 0);
      }
    });

    await page.getByTestId('tab-text').click();
    await page.getByTestId('text-filename-input').fill('huge-text.txt');
    await page.getByTestId('text-body-input').fill(hugeEntropyText);
    await page.getByTestId('submit-upload-button').click();

    await expect(page.getByTestId('upload-result-card')).toBeVisible({ timeout: 25_000 });
    const slug = ((await page.getByTestId('upload-result-slug').textContent()) ?? '')
      .trim()
      .replace('/f/', '');

    try {
      expect(singleShotCalled).toBe(false);
      expect(observedSizes.length).toBeGreaterThanOrEqual(4); // init + >=2 chunks + complete
      for (const sz of observedSizes) {
        expect(sz).toBeLessThan(100 * 1024);
      }

      const rawRes = await request.get(`${BASE_URL}/f/${slug}?raw=1`);
      expect(rawRes.status()).toBe(200);
      expect(await rawRes.text()).toBe(hugeEntropyText);
    } finally {
      await deleteRecordBySlug(request, slug);
    }
  });

  test('supports gzip Content-Encoding JSON, rejects corrupted chunks, and cleans up aborted chunked uploads', async ({
    request,
  }) => {
    // 1. CLI gzip JSON backward/forward compatibility
    const payload = JSON.stringify({
      text: 'hello from gzipped cli ' + 'repeat-'.repeat(500),
      filename: 'cli-gzip.txt',
      note: 'cli test',
      isPublic: true,
    });
    const gzipped = gzipSync(Buffer.from(payload, 'utf8'));
    const gzipRes = await request.post(`${BASE_URL}/api/upload/text`, {
      headers: {
        'X-Password': ADMIN_PASSWORD,
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
      },
      data: gzipped,
    });
    expect(gzipRes.status()).toBe(200);
    expect(gzipRes.headers()['x-cf-drop-api']).toBe('1');
    const gzipJson = (await gzipRes.json()) as { slug: string; sizeBytes: number };
    try {
      const fetched = await request.get(`${BASE_URL}/f/${gzipJson.slug}?raw=1`);
      expect(await fetched.text()).toBe(JSON.parse(payload).text);
    } finally {
      await deleteRecordBySlug(request, gzipJson.slug);
    }

    // 2. Genuine Worker 403 (anon disabled) carries X-CF-Drop-Api: 1
    await request.put(`${BASE_URL}/api/admin/settings`, {
      headers: { 'X-Password': ADMIN_PASSWORD },
      data: { anonUpload: { enabled: false } },
    });
    const deniedRes = await request.post(`${BASE_URL}/api/upload/text`, {
      data: { text: 'should be denied' },
    });
    expect(deniedRes.status()).toBe(403);
    expect(deniedRes.headers()['x-cf-drop-api']).toBe('1');

    // 3. Corrupted compressed chunk / size mismatch fails with 400 and abort cleans up R2 + anon quota
    await request.put(`${BASE_URL}/api/admin/settings`, {
      headers: { 'X-Password': ADMIN_PASSWORD },
      data: { anonUpload: { enabled: true, limitBytes: 100_000, resetUsage: true, durationMinutes: 0 } },
    });

    const initRes = await request.post(`${BASE_URL}/api/upload/text/init`, {
      data: { filename: 'bad.txt', sizeBytes: 500 },
    });
    expect(initRes.status()).toBe(200);
    const initJson = (await initRes.json()) as { recordId: string; uploadToken: string };

    const chunkRes = await request.post(
      `${BASE_URL}/api/upload/text/chunk?recordId=${initJson.recordId}&seq=0`,
      {
        headers: {
          'X-Upload-Token': initJson.uploadToken,
          'Content-Type': 'application/octet-stream',
        },
        data: Buffer.from([1, 2, 3, 4, 5]), // invalid deflate-raw stream
      }
    );
    expect(chunkRes.status()).toBe(200);

    const badComplete = await request.post(`${BASE_URL}/api/upload/text/complete`, {
      data: {
        recordId: initJson.recordId,
        uploadToken: initJson.uploadToken,
        chunkCount: 1,
        encoding: 'deflate-raw',
      },
    });
    expect(badComplete.status()).toBe(400);
    expect(badComplete.headers()['x-cf-drop-api']).toBe('1');

    // Abort and verify anon reservedBytes returns to 0 and temp chunks are deleted
    const abortRes = await request.post(`${BASE_URL}/api/upload/abort`, {
      data: { recordId: initJson.recordId, uploadToken: initJson.uploadToken },
    });
    expect(abortRes.status()).toBe(200);

    const settingsAfter = (await (
      await request.get(`${BASE_URL}/api/admin/settings`, {
        headers: { 'X-Password': ADMIN_PASSWORD },
      })
    ).json()) as { anonUpload: { reservedBytes: number; usedBytes: number } };
    expect(settingsAfter.anonUpload.reservedBytes).toBe(0);
    expect(settingsAfter.anonUpload.usedBytes).toBe(0);

    const scanRes = await request.post(`${BASE_URL}/api/admin/reconcile`, {
      headers: { 'X-Password': ADMIN_PASSWORD },
      data: { mode: 'scan' },
    });
    const scanJson = (await scanRes.json()) as {
      report: { orphanKeys: Array<{ key: string }> };
    };
    expect(
      scanJson.report.orphanKeys.filter((o) => o.key.startsWith('_tmp/text-uploads/'))
    ).toHaveLength(0);

    // Restore anon upload off
    await request.put(`${BASE_URL}/api/admin/settings`, {
      headers: { 'X-Password': ADMIN_PASSWORD },
      data: { anonUpload: { enabled: false } },
    });
  });
});
