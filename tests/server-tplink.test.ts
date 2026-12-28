import { constants as cryptoConstants, createHash, createHmac, privateDecrypt } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { describe, expect, it } from 'vite-plus/test';

import { getTplinkDispatcher, setTplinkTlsInsecure } from '../src/server/tplinkHttpHelpers.ts';
import {
  enumBand,
  filterGhostDuplicates,
  isPlaceholderMac,
  mergeClientRecord,
  normalizePct,
  parseMeshAps,
  parseMeshClients,
  parseSmartNetworkClients
} from '../src/server/tplinkParsers.ts';
import {
  aesDecryptBase64,
  aesEncryptBase64,
  buildRsaSpkiPem,
  buildSignature,
  generateAesPair,
  hashTplinkPassword,
  md5TplinkPassword,
  rsaEncryptHex,
  rsaPkcs1ChunkedHex,
  TplinkRouterSGClient
} from '../src/server/tplinkProtocol.ts';
import { makeRsaHexPair } from './helpers/tplinkRsa.ts';

function decryptOaepChunks(hex: string, privateKeyPem: string, modHexLen: number): string {
  const parts: string[] = [];
  for (let offset = 0; offset < hex.length; offset += modHexLen) {
    const chunkHex = hex.slice(offset, offset + modHexLen);
    const plain = privateDecrypt(
      {
        key: privateKeyPem,
        padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha1'
      },
      Buffer.from(chunkHex, 'hex')
    );
    parts.push(plain.toString('utf8'));
  }
  return parts.join('');
}

describe('server/tplinkProtocol', () => {
  it('round-trips AES-128-CBC PKCS#7 encryption with generated 16-digit key/iv', () => {
    const { key, iv } = generateAesPair();
    expect(key).toHaveLength(16);
    expect(iv).toHaveLength(16);
    expect(key.toString('utf8')).toMatch(/^\d{16}$/);
    expect(iv.toString('utf8')).toMatch(/^\d{16}$/);
    const plain = 'operation=read';
    const enc = aesEncryptBase64(plain, key, iv);
    expect(enc).not.toContain('operation');
    expect(aesDecryptBase64(enc, key, iv)).toBe(plain);
  });

  it('builds SPKI PEM, SHA-256 password hash, chunked RSA-OAEP login sign, and HMAC post-login sign', () => {
    const pwdKey = makeRsaHexPair();
    const signKey = makeRsaHexPair();
    const pem = buildRsaSpkiPem(pwdKey.modHex, pwdKey.expHex);
    expect(pem).toContain('BEGIN PUBLIC KEY');

    const cipherHex = rsaEncryptHex('hello-tplink', pwdKey.modHex, pwdKey.expHex);
    const decrypted = privateDecrypt(
      { key: pwdKey.privateKeyPem, padding: cryptoConstants.RSA_PKCS1_PADDING },
      Buffer.from(cipherHex, 'hex')
    ).toString('utf8');
    expect(decrypted).toBe('hello-tplink');

    expect(hashTplinkPassword('secret')).toBe(
      createHash('sha256').update('adminsecret', 'utf8').digest('hex')
    );
    expect(hashTplinkPassword('secret', '')).toBe(
      createHash('sha256').update('adminsecret', 'utf8').digest('hex')
    );
    expect(hashTplinkPassword('secret', 'custom')).toBe(
      createHash('sha256').update('customsecret', 'utf8').digest('hex')
    );

    const { key, iv } = generateAesPair();
    const session = {
      key,
      iv,
      seq: 1000,
      signKeyHex: signKey.modHex,
      signExpHex: signKey.expHex,
      pwdHashHex: hashTplinkPassword('secret'),
      rsaModHex: pwdKey.modHex,
      rsaExpHex: pwdKey.expHex
    };
    const loginSig = decryptOaepChunks(
      buildSignature(session, 42, true),
      signKey.privateKeyPem,
      signKey.modHex.length
    );
    expect(loginSig).toBe(
      `k=${key.toString('utf8')}&i=${iv.toString('utf8')}&h=${session.pwdHashHex}&s=1042`
    );

    const sampleCipher = 'YWJjZGVm';
    const dataHash = createHash('sha256').update(sampleCipher, 'utf8').digest('hex');
    const postBody = `h=${dataHash}&s=${String(1000 + sampleCipher.length)}`;
    const hmacKey = `k=${key.toString('utf8')}&i=${iv.toString('utf8')}`;
    const expectedPostSig =
      createHmac('sha256', hmacKey).update(postBody.slice(0, 53), 'utf8').digest('hex') +
      createHmac('sha256', hmacKey).update(postBody.slice(53), 'utf8').digest('hex');
    expect(buildSignature(session, sampleCipher.length, false, sampleCipher)).toBe(expectedPostSig);
  });

  it('authorize() follows TplinkRouterSG handshake with Referer, SHA-256, form payload, and OAEP sign', async () => {
    const pwdKey = makeRsaHexPair();
    const signKey = makeRsaHexPair();
    const expectedHash = createHash('sha256').update('adminmy-pass', 'utf8').digest('hex');
    let loginError: string | null = null;
    let loginOk = false;

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'content-type': 'application/json' });
        if (req.url?.includes('form=keys&operation=read')) {
          res.end(
            JSON.stringify({
              success: true,
              data: { password: [pwdKey.modHex, pwdKey.expHex], mode: 'ap', username: '' }
            })
          );
          return;
        }
        if (req.url?.includes('form=auth&operation=read')) {
          res.end(
            JSON.stringify({
              success: true,
              data: { key: [signKey.modHex, signKey.expHex], seq: 500 }
            })
          );
          return;
        }
        if (req.url?.includes('form=login')) {
          try {
            if (!req.headers.referer?.endsWith('/webpages/index.html')) {
              throw new Error(`Missing referer: ${String(req.headers.referer)}`);
            }
            const params = new URLSearchParams(body);
            const sign = params.get('sign') ?? '';
            const data = params.get('data') ?? '';
            const sigPlain = decryptOaepChunks(sign, signKey.privateKeyPem, signKey.modHex.length);
            const sigParams = new URLSearchParams(sigPlain);
            if (sigParams.get('h') !== expectedHash) {
              throw new Error(`Unexpected hash: ${String(sigParams.get('h'))}`);
            }
            if (sigParams.get('s') !== String(500 + data.length)) {
              throw new Error(`Unexpected seq: ${String(sigParams.get('s'))}`);
            }
            const aesKey = Buffer.from(sigParams.get('k') ?? '', 'utf8');
            const aesIv = Buffer.from(sigParams.get('i') ?? '', 'utf8');
            const payload = new URLSearchParams(aesDecryptBase64(data, aesKey, aesIv));
            if (payload.get('operation') !== 'login' || payload.get('confirm') !== 'true') {
              throw new Error(`Unexpected login payload: ${payload.toString()}`);
            }
            const decryptedPwd = privateDecrypt(
              { key: pwdKey.privateKeyPem, padding: cryptoConstants.RSA_PKCS1_PADDING },
              Buffer.from(payload.get('password') ?? '', 'hex')
            ).toString('utf8');
            if (decryptedPwd !== 'my-pass') {
              throw new Error(`Unexpected decrypted password`);
            }
            loginOk = true;
            const encResp = aesEncryptBase64(
              JSON.stringify({ success: true, data: { stok: 'test-stok-123' } }),
              aesKey,
              aesIv
            );
            res.end(JSON.stringify({ data: encResp }));
          } catch (err) {
            loginError = err instanceof Error ? err.message : String(err);
            res.end(JSON.stringify({ success: false }));
          }
          return;
        }
        res.end(JSON.stringify({ success: false }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const client = new TplinkRouterSGClient(`http://127.0.0.1:${String(port)}`, 'my-pass', 5);
      await client.authorize();
      expect(loginError).toBeNull();
      expect(loginOk).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('server/tplinkClient helpers', () => {
  it('normalizes percentages, bands, and placeholder MACs', () => {
    expect(normalizePct(0.42)).toBe(42);
    expect(normalizePct(67.3)).toBe(67.3);
    expect(normalizePct(-1)).toBeNull();
    expect(normalizePct(150)).toBeNull();
    expect(enumBand('band_2g')).toBe('2.4G');
    expect(enumBand('band_5g')).toBe('5G');
    expect(enumBand('band_6g')).toBe('6G');
    expect(enumBand('wired')).toBe('wired');
    expect(enumBand('other')).toBe('unknown');
    expect(isPlaceholderMac('02:00:00:00:00:01', null)).toBe(true);
    expect(isPlaceholderMac('02:00:00:00:00:01', '192.168.88.10')).toBe(false);
  });

  it('filters EasyMesh placeholder, hostname, and LAA/MLO ghost duplicates', () => {
    const map = new Map([
      [
        '02:00:00:00:00:01',
        {
          mac: '02:00:00:00:00:01',
          ip: null,
          hostname: 'ghost',
          band: 'unknown' as const,
          rssi: null
        }
      ],
      [
        'A8:BB:CC:DD:EE:01',
        {
          mac: 'A8:BB:CC:DD:EE:01',
          ip: '192.168.88.245',
          hostname: 'Poco-F8',
          band: '5G' as const,
          rssi: -55
        }
      ],
      [
        '11:22:33:44:55:66',
        {
          mac: '11:22:33:44:55:66',
          ip: null,
          hostname: 'poco f8',
          band: '5G' as const,
          rssi: null
        }
      ],
      [
        'AA:BB:CC:DD:EE:FF',
        { mac: 'AA:BB:CC:DD:EE:FF', ip: null, hostname: null, band: 'unknown' as const, rssi: null }
      ],
      [
        '00:11:22:33:44:55',
        {
          mac: '00:11:22:33:44:55',
          ip: '192.168.88.100',
          hostname: 'TV',
          band: 'wired' as const,
          rssi: null
        }
      ]
    ]);
    const filtered = filterGhostDuplicates(map);
    expect(filtered.map((c) => c.mac)).toEqual(['A8:BB:CC:DD:EE:01', '00:11:22:33:44:55']);
  });

  it('unwraps status.data envelope, includes main controller AP, and parses access_devices_wireless_host', () => {
    const status = {
      success: true,
      data: {
        lan_macaddr: '68-7F-F0-6B-3E-0C',
        lan_ipv4_ipaddr: '192.168.88.3',
        cpu_usage: 0.24,
        mem_usage: 0.51,
        access_devices_wireless_host: [
          {
            wire_type: '5G',
            macaddr: '2C-9C-58-22-D0-7D',
            ipaddr: '192.168.88.252',
            hostname: 'NOTEBOOK-FRANCO'
          },
          {
            wire_type: '2.4G',
            macaddr: 'B0-78-39-D2-A6-9A',
            ipaddr: '192.168.88.6',
            hostname: 'net_ac_A69A'
          }
        ]
      }
    };
    const satellites = [
      {
        name: 'Archer BE230',
        model: 'Archer BE230',
        ip: '192.168.88.4',
        mac: '68-7F-F0-21-8F-FC'
      }
    ];
    const aps = parseMeshAps(satellites, status);
    expect(aps).toHaveLength(2);
    expect(aps[0]).toMatchObject({
      ip: '192.168.88.3',
      mac: '68:7F:F0:6B:3E:0C',
      cpu_pct: 24,
      mem_used_pct: 51
    });
    expect(aps[1]).toMatchObject({
      name: 'Archer BE230',
      ip: '192.168.88.4',
      mac: '68:7F:F0:21:8F:FC',
      cpu_pct: null,
      mem_used_pct: null
    });

    const clients = parseMeshClients(status);
    expect(clients.size).toBe(2);
    expect(clients.get('2C:9C:58:22:D0:7D')).toMatchObject({
      ip: '192.168.88.252',
      hostname: 'NOTEBOOK-FRANCO',
      band: '5G'
    });
    expect(clients.get('B0:78:39:D2:A6:9A')).toMatchObject({
      ip: '192.168.88.6',
      band: '2.4G'
    });
  });

  it('parses smart_network loadDevice clients, skips offline entries, scales kbps to Mbps, and merges RSSI/rates', () => {
    const smart = parseSmartNetworkClients(
      [
        {
          mac: 'B0-78-39-D2-A6-9A',
          ip: '192.168.88.6',
          deviceName: 'net_ac_A69A',
          deviceTag: '2.4G',
          signal: -49,
          txrate: 65000,
          rxrate: 72200,
          onlineTime: 3600
        },
        {
          mac: '46-F2-86-7D-1F-41',
          ip: '192.168.88.35',
          deviceName: 'Offline-Phone',
          deviceTag: '5G',
          signal: -70,
          txrate: 480400,
          rxrate: 6000,
          onlineTime: 0
        },
        {
          mac: 'CC-40-85-AB-01-90',
          ip: '0.0.0.0',
          deviceName: 'WiZ-Bulb',
          deviceTag: '2.4G',
          signal: 0,
          txrate: 150000,
          rxrate: 52000,
          onlineTime: '120'
        }
      ],
      '68:7F:F0:6B:3E:0C'
    );

    expect(smart.size).toBe(2);
    expect(smart.has('46:F2:86:7D:1F:41')).toBe(false);
    expect(smart.get('B0:78:39:D2:A6:9A')).toEqual({
      mac: 'B0:78:39:D2:A6:9A',
      ip: '192.168.88.6',
      hostname: 'net_ac_A69A',
      band: '2.4G',
      rssi: -49,
      ap_mac: '68:7F:F0:6B:3E:0C',
      tx_rate_mbps: 65,
      rx_rate_mbps: 72.2,
      is_wired: false
    });
    expect(smart.get('CC:40:85:AB:01:90')).toMatchObject({
      ip: null,
      rssi: null,
      tx_rate_mbps: 150,
      rx_rate_mbps: 52
    });

    const base = {
      mac: 'B0:78:39:D2:A6:9A',
      ip: '192.168.88.6',
      hostname: 'net_ac_A69A',
      band: '2.4G' as const,
      rssi: null,
      ap_mac: '68:7F:F0:6B:3E:0C',
      tx_rate_mbps: null,
      rx_rate_mbps: null,
      is_wired: false
    };
    const merged = mergeClientRecord(base, smart.get('B0:78:39:D2:A6:9A')!);
    expect(merged).toMatchObject({
      rssi: -49,
      tx_rate_mbps: 65,
      rx_rate_mbps: 72.2
    });
  });

  it('toggles TP-Link-scoped insecure TLS dispatcher without mutating global fetch', () => {
    setTplinkTlsInsecure(false);
    expect(getTplinkDispatcher()).toBeUndefined();
    setTplinkTlsInsecure(true);
    expect(getTplinkDispatcher()).toBeDefined();
    setTplinkTlsInsecure(false);
    expect(getTplinkDispatcher()).toBeUndefined();
  });

  it('computes 32-char MD5 password hash and chunked RSA PKCS1 v1.5 signature for AX50 512-bit keys', () => {
    const hash = md5TplinkPassword('secret', '');
    expect(hash).toMatch(/^[0-9a-f]{32}$/);
    expect(hash).toBe(createHash('md5').update('adminsecret', 'utf8').digest('hex'));

    const { modHex, expHex } = makeRsaHexPair();
    const sigPlain = `k=1234567890123456&i=6543210987654321&h=${hash}&s=123456789`;
    const sign = rsaPkcs1ChunkedHex(sigPlain, modHex, expHex);
    // 84 bytes split into 2 chunks of 53 bytes -> 2 * modHex.length hex chars.
    expect(sign).toHaveLength(modHex.length * 2);
    expect(sign).toMatch(/^[0-9a-f]+$/);
  });
});
