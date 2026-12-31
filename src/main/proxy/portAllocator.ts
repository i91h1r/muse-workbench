import net from 'node:net';

export function isLoopbackPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => {
      resolve(false);
    });
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, '127.0.0.1');
  });
}

export async function allocateFreeLoopbackPorts(
  count: number,
  startPort = 24100,
  excludePorts?: ReadonlySet<number>,
): Promise<number[]> {
  if (count <= 0) return [];
  const ports: number[] = [];
  let candidate = Math.max(1024, startPort);
  const maxPort = 65534;

  while (ports.length < count && candidate <= maxPort) {
    // Avoid default v2rayN ports and any reserved/excluded ports
    if (candidate === 10808 || candidate === 10809 || excludePorts?.has(candidate)) {
      candidate += 1;
      continue;
    }
    if (await isLoopbackPortFree(candidate)) {
      ports.push(candidate);
    }
    candidate += 1;
  }

  if (ports.length < count) {
    throw new Error(`无法在 127.0.0.1 上分配 ${count} 个空闲端口`);
  }
  return ports;
}
