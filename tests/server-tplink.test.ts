import { constants as cryptoConstants, generateKeyPairSync, privateDecrypt } from 'node:crypto';

import { describe, expect, it } from 'vite-plus/test';

import {
  enumBand,
  filterGhostDuplicates,
  isPlaceholderMac,
  normalizePct
} from '../src/server/tplinkParsers.ts';
import {
  aesDecryptBase64,
  aesEncryptBase64,
  buildRsaSpkiPem,
  buildSignature,
  generateAesPair,
  hashTplinkPassword,
  rsaEncryptHex
} from '../src/server/tplinkProtocol.ts';

function makeRsaHexPair(): { modHex: string; expHex: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 1024 });
  const jwk = publicKey.export({ format: 'jwk' });
  if (!jwk.n || !jwk.e) throw new Error('Expected RSA JWK modulus and exponent');
  return {
    modHex: Buffer.from(jwk.n, 'base64url').toString('hex'),
    expHex: Buffer.from(jwk.e, 'base64url').toString('hex'),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  };
}

describe('server/tplinkProtocol', () => {
  it('round-trips AES-128-CBC PKCS#7 encryption with generated key/iv', () => {
    const { key, iv } = generateAesPair();
    expect(key).toHaveLength(16);
    expect(iv).toHaveLength(16);
    const plain = JSON.stringify({ operation: 'read', ok: true });
    const enc = aesEncryptBase64(plain, key, iv);
    expect(enc).not.toContain('operation');
    expect(aesDecryptBase64(enc, key, iv)).toBe(plain);
  });

  it('builds valid SPKI PEM, RSA PKCS#1 v1.5 encrypts, and signs login vs post-login', () => {
    const { modHex, expHex, privateKeyPem } = makeRsaHexPair();
    const pem = buildRsaSpkiPem(modHex, expHex);
    expect(pem).toContain('BEGIN PUBLIC KEY');

    const cipherHex = rsaEncryptHex('hello-tplink', modHex, expHex);
    const decrypted = privateDecrypt(
      { key: privateKeyPem, padding: cryptoConstants.RSA_PKCS1_PADDING },
      Buffer.from(cipherHex, 'hex')
    ).toString('utf8');
    expect(decrypted).toBe('hello-tplink');

    const { key, iv } = generateAesPair();
    const session = {
      key,
      iv,
      seq: 1000,
      signKeyHex: '00',
      pwdHashHex: hashTplinkPassword('secret'),
      rsaModHex: modHex,
      rsaExpHex: expHex
    };
    const loginSig = privateDecrypt(
      { key: privateKeyPem, padding: cryptoConstants.RSA_PKCS1_PADDING },
      Buffer.from(buildSignature(session, 42, true), 'hex')
    ).toString('utf8');
    expect(loginSig).toBe(
      `k=${key.toString('utf8')}&i=${iv.toString('utf8')}&h=${session.pwdHashHex}&s=1042`
    );

    const postSig = privateDecrypt(
      { key: privateKeyPem, padding: cryptoConstants.RSA_PKCS1_PADDING },
      Buffer.from(buildSignature(session, 42, false), 'hex')
    ).toString('utf8');
    expect(postSig).toBe(`h=${session.pwdHashHex}&s=1042`);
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
});
