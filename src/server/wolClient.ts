/**
 * Native Node.js `node:dgram` UDP broadcast Wake-on-LAN sender (port 9).
 */
import dgram from 'node:dgram';

import { buildMagicPacket, computeDirectedBroadcast } from '../shared/wol.ts';
import { isIpInCidr, type Settings } from './config.ts';

export const DEFAULT_WOL_UDP_PORT = 9;
const FALLBACK_BROADCAST_ADDR = '255.255.255.255';
const MAX_DIRECTED_BROADCAST_PREFIX = 31;

export function resolveWolBroadcastAddr(
  targetIp: string | null | undefined,
  settings: Pick<Settings, 'lanCidrs' | 'wolBroadcastAddr'>
): string {
  if (targetIp) {
    for (const cidr of settings.lanCidrs) {
      if (cidr.family !== 4 || cidr.prefix >= MAX_DIRECTED_BROADCAST_PREFIX) continue;
      if (isIpInCidr(targetIp, cidr)) {
        const directed = computeDirectedBroadcast(cidr.raw);
        if (directed) return directed;
      }
    }
  }
  return settings.wolBroadcastAddr ?? FALLBACK_BROADCAST_ADDR;
}

export async function sendWakeOnLanUdp(
  mac: string,
  broadcastAddr: string,
  port: number = DEFAULT_WOL_UDP_PORT
): Promise<void> {
  const packet = buildMagicPacket(mac);
  const socket = dgram.createSocket('udp4');
  let closed = false;
  const safeClose = (): void => {
    if (closed) return;
    closed = true;
    try {
      socket.close();
    } catch {
      // Ignore already-closed socket errors during cleanup.
    }
  };
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(0, () => {
        try {
          socket.setBroadcast(true);
          socket.send(packet, port, broadcastAddr, (err) => {
            if (err) reject(err);
            else resolve();
          });
        } catch (err) {
          reject(err);
        }
      });
    });
  } finally {
    safeClose();
  }
}
