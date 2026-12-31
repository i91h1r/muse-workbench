import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

export interface RangeProbeResult {
  supported: boolean;
  totalBytes: number;
  mimeType: string;
  finalUrl: string;
  suggestedFilename?: string;
}

export interface ChunkRequestOptions {
  localProxyPort?: number | null;
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RangeDownloadOptions extends ChunkRequestOptions {
  url: string;
  destPath: string;
  totalBytes: number;
  concurrency?: number;
  maxRetries?: number;
  onProgress?: (receivedBytes: number) => void;
}

export interface SingleStreamDownloadOptions extends ChunkRequestOptions {
  url: string;
  destPath: string;
  onMeta?: (meta: { totalBytes: number; mimeType: string; suggestedFilename?: string }) => void;
  onProgress?: (receivedBytes: number, totalBytes: number) => void;
}

function parseContentDispositionFilename(headerVal: string | undefined): string | undefined {
  if (!headerVal) return undefined;
  const starMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(headerVal);
  if (starMatch) {
    try {
      return decodeURIComponent(starMatch[1].trim().replace(/^"|"$/g, ''));
    } catch {
      return starMatch[1].trim().replace(/^"|"$/g, '');
    }
  }
  const plainMatch = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(headerVal);
  return plainMatch ? plainMatch[1].trim() : undefined;
}

function createProxyAgentSocket(
  localProxyPort: number,
  targetHost: string,
  targetPort: number,
  isHttps: boolean,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<net.Socket | tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('下载已取消'));
      return;
    }

    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      connectReq.destroy();
      reject(new Error('下载已取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const connectReq = http.request({
      host: '127.0.0.1',
      port: localProxyPort,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      timeout: timeoutMs,
    });

    connectReq.on('connect', (res, socket) => {
      if (settled) {
        socket.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        socket.destroy();
        reject(new Error(`代理隧道建立失败 (HTTP ${res.statusCode})`));
        return;
      }

      if (!isHttps) {
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve(socket);
        return;
      }

      const tlsSock = tls.connect(
        {
          socket,
          servername: targetHost,
          ALPNProtocols: ['http/1.1'],
        },
        () => {
          if (settled) {
            tlsSock.destroy();
            return;
          }
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          resolve(tlsSock);
        },
      );
      tlsSock.once('error', (err) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      });
    });

    connectReq.on('timeout', () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      connectReq.destroy();
      reject(new Error('代理连接超时'));
    });

    connectReq.on('error', (err) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    connectReq.end();
  });
}

async function openHttpResponse(
  rawUrl: string,
  extraHeaders: Record<string, string>,
  options: ChunkRequestOptions,
  maxRedirects = 5,
): Promise<{ res: http.IncomingMessage; req: http.ClientRequest; finalUrl: string }> {
  let currentUrl = rawUrl;
  const timeoutMs = options.timeoutMs ?? 20000;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (options.signal?.aborted) {
      throw new Error('下载已取消');
    }
    const parsed = new URL(currentUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`不支持的下载协议: ${parsed.protocol}`);
    }
    const isHttps = parsed.protocol === 'https:';
    const targetPort = parsed.port ? Number(parsed.port) : isHttps ? 443 : 80;
    const headers: Record<string, string> = {
      'Accept-Encoding': 'identity',
      ...(options.headers ?? {}),
      ...extraHeaders,
    };

    const result = await new Promise<{
      res: http.IncomingMessage;
      req: http.ClientRequest;
    }>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        fn();
      };

      const onAbort = (): void => {
        done(() => {
          req?.destroy();
          reject(new Error('下载已取消'));
        });
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        done(() => {
          req?.destroy();
          reject(new Error('下载连接超时'));
        });
      }, timeoutMs);

      let req: http.ClientRequest;

      const handleRes = (res: http.IncomingMessage): void => {
        done(() => resolve({ res, req }));
      };

      if (options.localProxyPort) {
        if (!isHttps) {
          req = http.request(
            {
              host: '127.0.0.1',
              port: options.localProxyPort,
              method: 'GET',
              path: currentUrl,
              headers: {
                Host: parsed.host,
                ...headers,
              },
            },
            handleRes,
          );
          req.on('error', (err) => done(() => reject(err)));
          req.end();
        } else {
          void createProxyAgentSocket(
            options.localProxyPort,
            parsed.hostname,
            targetPort,
            true,
            timeoutMs,
            options.signal,
          )
            .then((tlsSocket) => {
              if (settled) {
                tlsSocket.destroy();
                return;
              }
              req = https.request(
                {
                  host: parsed.hostname,
                  port: targetPort,
                  method: 'GET',
                  path: `${parsed.pathname}${parsed.search}`,
                  headers: {
                    Host: parsed.host,
                    ...headers,
                  },
                  createConnection: () => tlsSocket,
                },
                handleRes,
              );
              req.on('error', (err) => done(() => reject(err)));
              req.end();
            })
            .catch((err) => done(() => reject(err)));
        }
      } else {
        const mod = isHttps ? https : http;
        req = mod.request(
          {
            hostname: parsed.hostname,
            port: targetPort,
            method: 'GET',
            path: `${parsed.pathname}${parsed.search}`,
            headers,
          },
          handleRes,
        );
        req.on('error', (err) => done(() => reject(err)));
        req.end();
      }
    });

    const status = result.res.statusCode ?? 0;
    const loc = result.res.headers.location;
    if ((status === 301 || status === 302 || status === 303 || status === 307 || status === 308) && loc && hop < maxRedirects) {
      result.res.resume();
      result.req.destroy();
      currentUrl = new URL(Array.isArray(loc) ? loc[0] : loc, currentUrl).toString();
      continue;
    }

    return { res: result.res, req: result.req, finalUrl: currentUrl };
  }

  throw new Error('下载重定向次数过多');
}

/**
 * 探测目标直链是否支持 HTTP Range 分片并发下载（使用 GET bytes=0-0，兼容只允许 GET 签名的 CDN）。
 */
export async function probeRangeSupport(
  url: string,
  options: ChunkRequestOptions = {},
): Promise<RangeProbeResult> {
  try {
    const { res, req, finalUrl } = await openHttpResponse(
      url,
      { Range: 'bytes=0-0' },
      { ...options, timeoutMs: options.timeoutMs ?? 8000 },
    );

    const status = res.statusCode ?? 0;
    const contentRange = String(res.headers['content-range'] || '');
    const mimeType = String(res.headers['content-type'] || 'application/octet-stream').split(';')[0].trim();
    const suggestedFilename = parseContentDispositionFilename(
      Array.isArray(res.headers['content-disposition'])
        ? res.headers['content-disposition'][0]
        : res.headers['content-disposition'],
    );

    // 立即中止探测流，避免拉取多余字节
    res.destroy();
    req.destroy();

    if (status === 206) {
      const m = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(contentRange.trim());
      if (m) {
        const totalBytes = Number(m[1]);
        if (Number.isFinite(totalBytes) && totalBytes > 0) {
          return {
            supported: true,
            totalBytes,
            mimeType,
            finalUrl,
            suggestedFilename,
          };
        }
      }
    }

    const cl = Number(res.headers['content-length'] || 0);
    return {
      supported: false,
      totalBytes: Number.isFinite(cl) && cl > 0 ? cl : 0,
      mimeType,
      finalUrl,
      suggestedFilename,
    };
  } catch {
    return {
      supported: false,
      totalBytes: 0,
      mimeType: 'application/octet-stream',
      finalUrl: url,
    };
  }
}

/**
 * 并发 HTTP Range 分片下载并直接按偏移量写入目标文件，自带单分片重试与取消支持。
 */
export async function downloadWithRangeChunks(options: RangeDownloadOptions): Promise<void> {
  const { url, destPath, totalBytes, onProgress, signal } = options;
  const maxRetries = options.maxRetries ?? 3;
  const minChunkSize = 64 * 1024;
  const desiredThreads = Math.max(1, Math.min(16, options.concurrency ?? 8));
  const chunkCount = Math.max(1, Math.min(desiredThreads, Math.ceil(totalBytes / minChunkSize)));
  const chunkSize = Math.ceil(totalBytes / chunkCount);

  const ranges: Array<{ index: number; start: number; end: number }> = [];
  for (let i = 0; i < chunkCount; i++) {
    const start = i * chunkSize;
    if (start >= totalBytes) break;
    const end = Math.min(totalBytes - 1, start + chunkSize - 1);
    ranges.push({ index: i, start, end });
  }

  const chunkProgress = new Array<number>(ranges.length).fill(0);
  let lastEmit = 0;
  const emitProgress = (force = false): void => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastEmit < 120) return;
    lastEmit = now;
    const sum = chunkProgress.reduce((acc, v) => acc + v, 0);
    onProgress(Math.min(totalBytes, sum));
  };

  const fh = await fs.promises.open(destPath, 'w');
  try {
    await fh.truncate(totalBytes);

    let cursor = 0;
    const downloadOneChunk = async (chunk: { index: number; start: number; end: number }): Promise<void> => {
      const expectedLen = chunk.end - chunk.start + 1;
      let lastErr: Error = new Error('分片下载失败');

      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        if (signal?.aborted) throw new Error('下载已取消');
        chunkProgress[chunk.index] = 0;
        let writeOffset = chunk.start;
        let receivedInChunk = 0;

        try {
          const { res, req } = await openHttpResponse(
            url,
            { Range: `bytes=${chunk.start}-${chunk.end}` },
            options,
          );
          const status = res.statusCode ?? 0;
          if (status !== 206 && !(status === 200 && chunk.start === 0 && expectedLen === totalBytes)) {
            res.destroy();
            req.destroy();
            throw new Error(`分片请求返回异常状态 HTTP ${status}`);
          }

          await new Promise<void>((resolve, reject) => {
            let writeChain = Promise.resolve();
            let failed = false;

            const fail = (err: Error): void => {
              if (failed) return;
              failed = true;
              res.destroy();
              req.destroy();
              reject(err);
            };

            const onAbort = (): void => fail(new Error('下载已取消'));
            signal?.addEventListener('abort', onAbort, { once: true });

            res.on('data', (buf: Buffer) => {
              if (failed) return;
              const remaining = expectedLen - receivedInChunk;
              if (remaining <= 0) return;
              const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
              const offset = writeOffset;
              writeOffset += slice.length;
              receivedInChunk += slice.length;
              chunkProgress[chunk.index] = receivedInChunk;
              emitProgress(false);

              res.pause();
              writeChain = writeChain
                .then(async () => {
                  if (failed) return;
                  await fh.write(slice, 0, slice.length, offset);
                })
                .then(() => {
                  if (!failed && !res.destroyed) res.resume();
                })
                .catch((err) => fail(err instanceof Error ? err : new Error(String(err))));
            });

            res.on('error', (err) => fail(err));
            res.on('end', () => {
              void writeChain.then(() => {
                signal?.removeEventListener('abort', onAbort);
                if (failed) return;
                if (receivedInChunk < expectedLen) {
                  reject(new Error(`分片不完整 (${receivedInChunk}/${expectedLen})`));
                } else {
                  resolve();
                }
              });
            });
          });

          emitProgress(false);
          return;
        } catch (err) {
          lastErr = err instanceof Error ? err : new Error(String(err));
          if (signal?.aborted || attempt >= maxRetries) {
            throw lastErr;
          }
          await new Promise((r) => setTimeout(r, 350 * attempt));
        }
      }
      throw lastErr;
    };

    const worker = async (): Promise<void> => {
      while (cursor < ranges.length) {
        const next = ranges[cursor++];
        if (!next) break;
        await downloadOneChunk(next);
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(desiredThreads, ranges.length) }, () => worker()),
    );
    emitProgress(true);
  } finally {
    await fh.close();
  }
}

/**
 * 单流兜底下载（用于右键直接保存但不支持 Range 的图片或小文件）。
 */
export async function downloadSingleStream(options: SingleStreamDownloadOptions): Promise<{
  totalBytes: number;
  mimeType: string;
  suggestedFilename?: string;
}> {
  const { url, destPath, onMeta, onProgress, signal } = options;
  const { res, req } = await openHttpResponse(url, {}, options);
  const status = res.statusCode ?? 0;
  if (status < 200 || status >= 300) {
    res.destroy();
    req.destroy();
    throw new Error(`下载失败 (HTTP ${status})`);
  }

  const totalBytes = Number(res.headers['content-length'] || 0) || 0;
  const mimeType = String(res.headers['content-type'] || 'application/octet-stream').split(';')[0].trim();
  const suggestedFilename = parseContentDispositionFilename(
    Array.isArray(res.headers['content-disposition'])
      ? res.headers['content-disposition'][0]
      : res.headers['content-disposition'],
  );
  onMeta?.({ totalBytes, mimeType, suggestedFilename });

  const ws = fs.createWriteStream(destPath);
  let received = 0;
  let lastEmit = 0;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      res.destroy();
      req.destroy();
      ws.destroy();
      reject(err);
    };

    const onAbort = (): void => fail(new Error('下载已取消'));
    signal?.addEventListener('abort', onAbort, { once: true });

    res.on('data', (chunk: Buffer) => {
      received += chunk.length;
      const now = Date.now();
      if (onProgress && now - lastEmit >= 120) {
        lastEmit = now;
        onProgress(received, totalBytes);
      }
    });
    res.on('error', (err) => fail(err));
    ws.on('error', (err) => fail(err));
    ws.on('finish', () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      onProgress?.(received, totalBytes || received);
      resolve();
    });
    res.pipe(ws);
  });

  return { totalBytes: totalBytes || received, mimeType, suggestedFilename };
}
