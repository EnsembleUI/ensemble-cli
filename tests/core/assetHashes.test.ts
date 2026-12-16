import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cloudAssetMd5, localAssetMd5, withAssetHashes } from '../../src/core/assetHashes.js';
import { EnsembleDocumentType, type AssetDTO } from '../../src/core/dto.js';

const md5 = (data: Buffer) => crypto.createHash('md5').update(data).digest('base64');

function asset(fileName: string, extra: Partial<AssetDTO> = {}): AssetDTO {
  return {
    id: `asset:${fileName}`,
    name: fileName,
    content: '',
    type: EnsembleDocumentType.Asset,
    fileName,
    ...extra,
  };
}

function hashResponse(header: string | null, status = 206) {
  return new Response('x', {
    status,
    headers: header === null ? {} : { 'x-goog-hash': header },
  });
}

describe('assetHashes', () => {
  const originalFetch = globalThis.fetch;
  let projectRoot: string;

  beforeEach(async () => {
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ensemble-asset-hashes-'));
    await fs.mkdir(path.join(projectRoot, 'assets'));
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  it('localAssetMd5 returns the base64 MD5 of the file, or undefined if missing', async () => {
    const data = Buffer.from([1, 2, 3]);
    await fs.writeFile(path.join(projectRoot, 'assets', 'logo.png'), data);

    expect(await localAssetMd5(projectRoot, 'logo.png')).toBe(md5(data));
    expect(await localAssetMd5(projectRoot, 'missing.png')).toBeUndefined();
  });

  it('cloudAssetMd5 reads md5 from x-goog-hash with a 1-byte range request', async () => {
    const fetchMock = vi.fn(async () =>
      hashResponse('crc32c=XNBw2w==, md5=mJ0UfGPZhqaxasoZyxIFkw==')
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    expect(await cloudAssetMd5('https://cdn.example.com/a.png')).toBe('mJ0UfGPZhqaxasoZyxIFkw==');
    expect(fetchMock).toHaveBeenCalledWith('https://cdn.example.com/a.png', {
      headers: { Range: 'bytes=0-0' },
    });
  });

  it('cloudAssetMd5 returns undefined without an md5 hash, on HTTP errors and on network errors', async () => {
    const responses: Array<() => Promise<Response>> = [
      async () => hashResponse('crc32c=XNBw2w=='),
      async () => hashResponse(null),
      async () => hashResponse('md5=abc', 403),
      async () => {
        throw new Error('offline');
      },
    ];
    for (const respond of responses) {
      globalThis.fetch = respond as unknown as typeof fetch;
      expect(await cloudAssetMd5('https://cdn.example.com/a.png')).toBeUndefined();
    }
  });

  it('withAssetHashes only hashes active assets present on both sides', async () => {
    const data = Buffer.from([9, 9, 9]);
    await fs.writeFile(path.join(projectRoot, 'assets', 'shared.png'), data);
    await fs.writeFile(path.join(projectRoot, 'assets', 'local-only.png'), data);
    const fetchMock = vi.fn(async () => hashResponse('md5=cloudhash'));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await withAssetHashes(
      projectRoot,
      [asset('shared.png'), asset('local-only.png')],
      [
        asset('shared.png', { id: 'c1', publicUrl: 'https://cdn.example.com/shared.png' }),
        asset('cloud-only.png', { id: 'c2', publicUrl: 'https://cdn.example.com/cloud-only.png' }),
        asset('local-only.png', {
          id: 'c3',
          isArchived: true,
          publicUrl: 'https://cdn.example.com/local-only.png',
        }),
      ]
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.localAssets?.map((a) => a.md5)).toEqual([md5(data), undefined]);
    expect(result.cloudAssets?.map((a) => a.md5)).toEqual(['cloudhash', undefined, undefined]);
  });
});
