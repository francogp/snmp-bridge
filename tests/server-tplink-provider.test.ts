import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { describe, expect, it } from 'vite-plus/test';

import { TplinkAxClient } from '../src/server/tplinkAxProtocol.ts';
import { TplinkClassicClient } from '../src/server/tplinkClassicProtocol.ts';
import {
  aesDecryptBase64,
  aesEncryptBase64,
  TplinkRouterSGClient
} from '../src/server/tplinkProtocol.ts';
import { createTplinkHttpClient } from '../src/server/tplinkProvider.ts';
import { makeRsaHexPair } from './helpers/tplinkRsa.ts';

async function withMockServer(
  handler: (url: string, body: string) => { status?: number; json: unknown },
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const out = handler(req.url ?? '', body);
      res.writeHead(out.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    await fn(`http://127.0.0.1:${String(port)}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('server/tplinkProvider', () => {
  it('selects TplinkRouterSGClient when keys include mode and auth returns key + seq', async () => {
    const pwdKey = makeRsaHexPair();
    const signKey = makeRsaHexPair();
    await withMockServer(
      (url) => {
        if (url.includes('form=keys')) {
          return { json: { data: { password: [pwdKey.modHex, pwdKey.expHex], mode: 'ap' } } };
        }
        if (url.includes('form=auth')) {
          return { json: { data: { key: [signKey.modHex, signKey.expHex], seq: 100 } } };
        }
        return { status: 404, json: {} };
      },
      async (baseUrl) => {
        const client = await createTplinkHttpClient(baseUrl, 'pass', 3);
        expect(client).toBeInstanceOf(TplinkRouterSGClient);
      }
    );
  });

  it('selects TplinkAxClient when keys set protocol to ax and auth returns key + seq', async () => {
    const pwdKey = makeRsaHexPair();
    const signKey = makeRsaHexPair();
    await withMockServer(
      (url) => {
        if (url.includes('form=keys')) {
          return {
            json: { data: { password: [pwdKey.modHex, pwdKey.expHex], protocol: 'ax' } }
          };
        }
        if (url.includes('form=auth')) {
          return { json: { data: { key: [signKey.modHex, signKey.expHex], seq: 200 } } };
        }
        return { status: 404, json: {} };
      },
      async (baseUrl) => {
        const client = await createTplinkHttpClient(baseUrl, 'pass', 3);
        expect(client).toBeInstanceOf(TplinkAxClient);
      }
    );
  });

  it('selects TplinkClassicClient when only form=keys returns password key without form=auth', async () => {
    const pwdKey = makeRsaHexPair();
    await withMockServer(
      (url) => {
        if (url.includes('form=keys')) {
          return {
            json: { data: { password: [pwdKey.modHex, pwdKey.expHex], username: 'admin' } }
          };
        }
        return { status: 404, json: {} };
      },
      async (baseUrl) => {
        const client = await createTplinkHttpClient(baseUrl, 'pass', 3);
        expect(client).toBeInstanceOf(TplinkClassicClient);
      }
    );
  });

  it('fails loudly when no TP-Link dialect matches', async () => {
    await withMockServer(
      () => ({ status: 404, json: { error: 'not found' } }),
      async (baseUrl) => {
        await expect(createTplinkHttpClient(baseUrl, 'pass', 3)).rejects.toThrow(
          /Unsupported TP-Link router dialect/
        );
      }
    );
  });

  it('normalizes Classic client auth/status/firmware/logout without SG HMAC', async () => {
    const pwdKey = makeRsaHexPair();
    const expectedMd5 = createHash('md5').update('adminsecret', 'utf8').digest('hex');
    expect(expectedMd5).toHaveLength(32);
    await withMockServer(
      (url) => {
        if (url.includes('form=keys')) {
          return {
            json: { data: { password: [pwdKey.modHex, pwdKey.expHex], username: 'admin' } }
          };
        }
        if (url.includes('form=login')) {
          return { json: { data: { stok: 'classic-stok' } } };
        }
        if (url.includes('form=all')) {
          return { json: { data: { cpu_usage: 0.15, mem_usage: 0.4 } } };
        }
        if (url.includes('form=upgrade')) {
          return { json: { data: { model: 'Archer C6U', firmware_version: '1.2.3' } } };
        }
        if (url.includes('form=mesh_sclient_list_all')) {
          return { json: { data: { mesh_sclient_list: [] } } };
        }
        return { json: { success: true } };
      },
      async (baseUrl) => {
        const client = new TplinkClassicClient(baseUrl, 'secret', 3);
        await client.authorize();
        const status = await client.getStatus();
        const fw = await client.getFirmware();
        const nodes = await client.getMeshNodes();
        await client.logout();
        expect(status).toEqual({ data: { cpu_usage: 0.15, mem_usage: 0.4 } });
        expect(fw).toEqual({ data: { model: 'Archer C6U', firmware_version: '1.2.3' } });
        expect(nodes).toEqual([]);
      }
    );
  });

  it('keeps AES round-trip decryption compatible for Classic/AX response envelopes', () => {
    const key = Buffer.from('1234567890123456', 'utf8');
    const iv = Buffer.from('6543210987654321', 'utf8');
    const enc = aesEncryptBase64(JSON.stringify({ data: { stok: 's' } }), key, iv);
    expect(JSON.parse(aesDecryptBase64(enc, key, iv))).toEqual({ data: { stok: 's' } });
  });
});
