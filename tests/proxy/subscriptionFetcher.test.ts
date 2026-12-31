import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { fetchSubscriptionYaml } from '../../src/main/proxy/subscriptionFetcher';

describe('subscriptionFetcher', () => {
  it('sends a Clash User-Agent when fetching through a local HTTP proxy so airports return Clash YAML instead of Base64 URIs', async () => {
    let seenUa = '';
    const fakeLocalProxy = http.createServer((req, res) => {
      seenUa = String(req.headers['user-agent'] || '');
      if (seenUa.toLowerCase().includes('clash')) {
        res.writeHead(200, { 'Content-Type': 'text/yaml; charset=utf-8' });
        res.end('proxies:\n  - name: "US-01"\n    type: vless\n    server: a.example\n    port: 443\n');
      } else {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(Buffer.from('vless://1111@a.example:443#US-01').toString('base64'));
      }
    });
    await new Promise<void>((resolve) => fakeLocalProxy.listen(0, '127.0.0.1', () => resolve()));
    const port = (fakeLocalProxy.address() as { port: number }).port;

    try {
      const yaml = await fetchSubscriptionYaml('http://sub.example.test/api/v1/sub', {
        proxyUrl: `http://127.0.0.1:${port}`,
      });
      expect(seenUa.toLowerCase()).toContain('clash');
      expect(yaml).toContain('proxies:');
    } finally {
      fakeLocalProxy.closeAllConnections();
      await new Promise<void>((resolve) => fakeLocalProxy.close(() => resolve()));
    }
  });

  it('falls back to direct fetch automatically when a configured local proxy port is closed (v2rayN not running)', async () => {
    const directServer = http.createServer((req, res) => {
      const ua = String(req.headers['user-agent'] || '');
      if (!ua.toLowerCase().includes('clash')) {
        res.writeHead(400);
        res.end('expected clash ua');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/yaml; charset=utf-8' });
      res.end('proxies:\n  - name: "JP-01"\n    type: vless\n    server: jp.example\n    port: 443\n');
    });
    await new Promise<void>((resolve) => directServer.listen(0, '127.0.0.1', () => resolve()));
    const directPort = (directServer.address() as { port: number }).port;

    // Pick a definitely-closed port by listening and closing immediately
    const closedProbe = http.createServer();
    await new Promise<void>((resolve) => closedProbe.listen(0, '127.0.0.1', () => resolve()));
    const closedPort = (closedProbe.address() as { port: number }).port;
    await new Promise<void>((resolve) => closedProbe.close(() => resolve()));

    try {
      const yaml = await fetchSubscriptionYaml(`http://127.0.0.1:${directPort}/sub`, {
        proxyUrl: `http://127.0.0.1:${closedPort}`,
      });
      expect(yaml).toContain('JP-01');
    } finally {
      directServer.closeAllConnections();
      await new Promise<void>((resolve) => directServer.close(() => resolve()));
    }
  });
});
