import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';

import { processWithConcurrency } from './concurrency.js';
import type { AssetDTO } from './dto.js';

const ASSET_HASH_CONCURRENCY = 8;

/** Base64 MD5 of a local file under assets/, in the same form as Cloud Storage's x-goog-hash. */
export async function localAssetMd5(
  projectRoot: string,
  fileName: string
): Promise<string | undefined> {
  try {
    const content = await fs.readFile(path.join(projectRoot, 'assets', fileName));
    return crypto.createHash('md5').update(content).digest('base64');
  } catch {
    return undefined;
  }
}

/**
 * Base64 MD5 of a cloud asset, read from the x-goog-hash header of its download URL.
 * Requests a single byte so the file itself isn't downloaded.
 */
export async function cloudAssetMd5(publicUrl: string): Promise<string | undefined> {
  try {
    const res = await fetch(publicUrl, { headers: { Range: 'bytes=0-0' } });
    await res.body?.cancel();
    if (!res.ok) return undefined;
    // Multiple x-goog-hash headers are joined as "crc32c=..., md5=...".
    const match = /(?:^|[,\s])md5=([^,\s]+)/.exec(res.headers.get('x-goog-hash') ?? '');
    return match?.[1];
  } catch {
    return undefined;
  }
}

/**
 * Adds md5 to the local and cloud assets that exist on both sides, so the diff can tell
 * when a file kept its name but changed. An asset whose hash can't be read on either
 * side gets none, and is treated as unchanged.
 */
export async function withAssetHashes(
  projectRoot: string,
  localAssets: AssetDTO[] | undefined,
  cloudAssets: AssetDTO[] | undefined
): Promise<{ localAssets: AssetDTO[] | undefined; cloudAssets: AssetDTO[] | undefined }> {
  const localFiles = new Set((localAssets ?? []).map((asset) => asset.fileName));
  const shared = (cloudAssets ?? []).filter(
    (asset) => asset.isArchived !== true && asset.publicUrl && localFiles.has(asset.fileName)
  );
  if (shared.length === 0) return { localAssets, cloudAssets };

  const localHashes = new Map<string, string>();
  const cloudHashes = new Map<string, string>();
  await processWithConcurrency(
    shared,
    async (cloud) => {
      const [local, remote] = await Promise.all([
        localAssetMd5(projectRoot, cloud.fileName),
        cloudAssetMd5(cloud.publicUrl as string),
      ]);
      if (local) localHashes.set(cloud.fileName, local);
      if (remote) cloudHashes.set(cloud.fileName, remote);
    },
    ASSET_HASH_CONCURRENCY
  );

  return {
    localAssets: localAssets?.map((asset) => {
      const md5 = localHashes.get(asset.fileName);
      return md5 ? { ...asset, md5 } : asset;
    }),
    cloudAssets: cloudAssets?.map((asset) => {
      const md5 = asset.isArchived !== true ? cloudHashes.get(asset.fileName) : undefined;
      return md5 ? { ...asset, md5 } : asset;
    }),
  };
}
