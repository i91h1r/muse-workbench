import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

interface GithubAsset {
  name?: unknown;
  browser_download_url?: unknown;
}

interface GithubRelease {
  tag_name?: unknown;
  assets?: unknown;
}

export function resolveMihomoAssetUrl(releaseJson: unknown): { name: string; downloadUrl: string } {
  const release = releaseJson as GithubRelease;
  const assets = Array.isArray(release?.assets) ? (release.assets as GithubAsset[]) : [];

  const exactMatch = assets.find(
    (a) =>
      typeof a?.name === 'string' &&
      typeof a?.browser_download_url === 'string' &&
      /^mihomo-darwin-arm64-v[\d.]+\.gz$/.test(a.name),
  );

  const fallbackMatch =
    exactMatch ??
    assets.find(
      (a) =>
        typeof a?.name === 'string' &&
        typeof a?.browser_download_url === 'string' &&
        a.name.startsWith('mihomo-darwin-arm64-') &&
        a.name.endsWith('.gz') &&
        !a.name.includes('compatible') &&
        !a.name.includes('go120') &&
        !a.name.includes('alpha'),
    );

  if (!fallbackMatch || typeof fallbackMatch.name !== 'string' || typeof fallbackMatch.browser_download_url !== 'string') {
    throw new Error('Could not locate mihomo darwin-arm64 .gz asset in GitHub release metadata');
  }

  return {
    name: fallbackMatch.name,
    downloadUrl: fallbackMatch.browser_download_url,
  };
}

async function fetchWithOptionalProxy(url: string, extraInit?: RequestInit): Promise<Response> {
  const headers = {
    'User-Agent': 'muse-workbench-builder',
    Accept: 'application/vnd.github+json',
    ...(extraInit?.headers ?? {}),
  };
  const proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.https_proxy || process.env.http_proxy;
  if (proxy) {
    return fetch(url, { ...extraInit, headers, proxy } as RequestInit);
  }
  return fetch(url, { ...extraInit, headers });
}

async function resolveLatestAssetFromWebFallback(): Promise<{ name: string; downloadUrl: string }> {
  const res = await fetchWithOptionalProxy('https://github.com/MetaCubeX/mihomo/releases/latest', {
    redirect: 'manual',
    headers: { Accept: 'text/html' },
  });
  const loc = res.headers.get('location') || '';
  const match = loc.match(/\/releases\/tag\/(v[\d.]+)/);
  const tag = match?.[1];
  if (!tag) {
    throw new Error(`Could not resolve latest mihomo tag from GitHub redirect (HTTP ${res.status}, location=${loc})`);
  }
  const name = `mihomo-darwin-arm64-${tag}.gz`;
  return {
    name,
    downloadUrl: `https://github.com/MetaCubeX/mihomo/releases/download/${tag}/${name}`,
  };
}

async function main(): Promise<void> {
  const targetPath = path.resolve(process.cwd(), 'resources/bin/mihomo');
  if (fs.existsSync(targetPath) && !process.argv.includes('--force')) {
    console.log(`mihomo already exists at ${targetPath}`);
    return;
  }

  const releaseUrl = 'https://api.github.com/repos/MetaCubeX/mihomo/releases/latest';
  console.log(`Fetching latest MetaCubeX/mihomo release metadata...`);
  let asset: { name: string; downloadUrl: string };
  const metaRes = await fetchWithOptionalProxy(releaseUrl);
  if (metaRes.ok) {
    const releaseJson = await metaRes.json();
    asset = resolveMihomoAssetUrl(releaseJson);
  } else {
    console.log(`GitHub API returned HTTP ${metaRes.status}, falling back to release redirect lookup...`);
    asset = await resolveLatestAssetFromWebFallback();
  }
  console.log(`Downloading ${asset.name}...`);

  const binRes = await fetchWithOptionalProxy(asset.downloadUrl);
  if (!binRes.ok) {
    throw new Error(`Failed downloading ${asset.name}: HTTP ${binRes.status}`);
  }
  const gzBuffer = Buffer.from(await binRes.arrayBuffer());
  const rawBinary = gunzipSync(gzBuffer);

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, rawBinary, { mode: 0o755 });
  fs.chmodSync(targetPath, 0o755);
  console.log(`Saved mihomo darwin-arm64 binary to ${targetPath} (${rawBinary.byteLength} bytes)`);
}

const isMainModule =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  main().catch((err) => {
    console.error('[fetch-mihomo] failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
