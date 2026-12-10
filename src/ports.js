import net from 'node:net';
import { LaneError } from './util.js';

function tryListen(port, host) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', (e) => resolve(e.code === 'EADDRNOTAVAIL' || e.code === 'EAFNOSUPPORT'));
    srv.listen({ port, host, exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

/** True when nothing is listening on the port (checked on IPv4 and IPv6). */
export async function isPortFree(port) {
  return (await tryListen(port, '127.0.0.1')) && (await tryListen(port, '::'));
}

export function blockFor(index, { portBase, portsPerLane }) {
  const start = portBase + (index - 1) * portsPerLane;
  return Array.from({ length: portsPerLane }, (_, i) => start + i);
}

/**
 * Pick the lowest lane index >= 1 whose port block is not reserved by another
 * lane (in any repo) and whose ports are free right now.
 */
export async function allocateIndex(usedIndexes, cfg, { checkFree = true, maxIndex = 500 } = {}) {
  const used = new Set(usedIndexes);
  for (let i = 1; i <= maxIndex; i++) {
    if (used.has(i)) continue;
    const block = blockFor(i, cfg);
    if (block[block.length - 1] > 65535) break;
    if (checkFree) {
      let ok = true;
      for (const p of block) if (!(await isPortFree(p))) { ok = false; break; }
      if (!ok) continue;
    }
    return i;
  }
  throw new LaneError('No free port block left. Remove old lanes with `agentlanes rm` or change portBase.');
}
