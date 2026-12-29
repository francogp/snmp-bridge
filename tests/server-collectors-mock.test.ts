import {
  createDecipheriv,
  createHash,
  generateKeyPairSync,
  privateDecrypt,
  constants
} from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import { collectDhcpLeases } from '../src/server/dhcpClient.ts';
import { createAppServer } from '../src/server/main.ts';
import { collectNvr } from '../src/server/nvrClient.ts';
import { BridgeState } from '../src/server/poller.ts';
import { SnmpClient } from '../src/server/snmpClient.ts';
import { OID_SYS_NAME, OID_SYS_UPTIME } from '../src/server/snmpOids.ts';
import { TplinkClient } from '../src/server/tplinkClient.ts';
import { aesEncryptBase64, TplinkRouterSGClient } from '../src/server/tplinkProtocol.ts';
import { loginTestAdmin, TEST_AUTH_ENV } from './helpers/testAuth.ts';

const servers: Server[] = [];
const tempDirs: string[] = [];

async function startServer(
  handler: Parameters<typeof createServer>[1]
): Promise<{ url: string; hostPort: string }> {
  const srv = createServer(handler);
  servers.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${String(port)}`, hostPort: `127.0.0.1:${String(port)}` };
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe('server/dhcpClient collectDhcpLeases', () => {
  it('fetches leases and rejects HTTP errors and non-array JSON', async () => {
    let mode: 'ok' | 'err' | 'bad-json' = 'ok';
    const { url } = await startServer((req, res) => {
      if (mode === 'err') {
        res.writeHead(500);
        res.end('fail');
        return;
      }
      if (mode === 'bad-json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"not":"array"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            'mac-address': 'aa:bb:cc:dd:ee:01',
            address: '192.168.88.10',
            'host-name': 'nas',
            comment: 'NAS',
            status: 'bound'
          }
        ])
      );
    });
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      ROUTER_REST_ENABLED: 'true',
      ROUTER_REST_URL: url,
      ROUTER_REST_USER: 'admin',
      ROUTER_REST_PASS: 'pass'
    });

    const target = settings.routerRestTargets[0];
    expect(target).toBeDefined();
    if (!target) return;

    const leases = await collectDhcpLeases(target);
    expect(leases.get('AA:BB:CC:DD:EE:01')?.hostname).toBe('nas');

    mode = 'err';
    await expect(collectDhcpLeases(target)).rejects.toThrow('HTTP 500');

    mode = 'bad-json';
    await expect(collectDhcpLeases(target)).rejects.toThrow('non-array');
  });

  it('parses multiple ROUTER_REST_URL targets with optional per-router credentials', () => {
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      ROUTER_REST_ENABLED: 'true',
      ROUTER_REST_URL: 'https://192.168.0.1:8443, https://192.168.1.1:8443',
      ROUTER_REST_USER: 'shared-user',
      ROUTER_REST_PASS: 'shared-pass',
      ROUTER_REST_CREDENTIALS: JSON.stringify({
        'https://192.168.1.1:8443': {
          user: 'r2-user',
          pass: 'r2-pass',
          verifyTls: true,
          timeoutSec: 12
        }
      })
    });
    expect(settings.routerRestTargets).toHaveLength(2);
    expect(settings.routerRestTargets[0]).toMatchObject({
      url: 'https://192.168.0.1:8443',
      hostname: '192.168.0.1',
      user: 'shared-user',
      pass: 'shared-pass',
      verifyTls: false
    });
    expect(settings.routerRestTargets[1]).toMatchObject({
      url: 'https://192.168.1.1:8443',
      hostname: '192.168.1.1',
      user: 'r2-user',
      pass: 'r2-pass',
      verifyTls: true,
      timeoutSec: 12
    });
  });

  it('fails loudly on invalid ROUTER_REST_URL or invalid ROUTER_REST_CREDENTIALS JSON', () => {
    expect(() =>
      loadSettings({
        ...TEST_AUTH_ENV,
        BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
        ROUTER_ENABLED: 'false',
        SWITCH_ENABLED: 'false',
        ROUTER_REST_ENABLED: 'true',
        ROUTER_REST_URL: 'not-a-valid-url',
        ROUTER_REST_USER: 'u',
        ROUTER_REST_PASS: 'p'
      })
    ).toThrow('Invalid ROUTER_REST_URL');

    expect(() =>
      loadSettings({
        ...TEST_AUTH_ENV,
        BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
        ROUTER_ENABLED: 'false',
        SWITCH_ENABLED: 'false',
        ROUTER_REST_ENABLED: 'true',
        ROUTER_REST_URL: 'https://192.168.0.1:8443',
        ROUTER_REST_CREDENTIALS: '{broken-json'
      })
    ).toThrow('ROUTER_REST_CREDENTIALS');

    expect(() =>
      loadSettings({
        ...TEST_AUTH_ENV,
        BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
        ROUTER_ENABLED: 'false',
        SWITCH_ENABLED: 'false',
        ROUTER_REST_ENABLED: 'true',
        ROUTER_REST_URL: 'https://192.168.0.1:8443',
        ROUTER_REST_USER: 'u',
        ROUTER_REST_PASS: 'p',
        ROUTER_REST_CREDENTIALS: JSON.stringify({
          'https://192.168.0.1:8443': { timeoutSec: 0 }
        })
      })
    ).toThrow('Invalid ROUTER_REST_CREDENTIALS timeoutSec');
  });
});

describe('server/nvrClient collectNvr', () => {
  it('collects deviceInfo, status, storage, channels, and SMART over Digest HTTP', async () => {
    const { hostPort } = await startServer((req, res) => {
      const auth = req.headers.authorization;
      if (!auth?.startsWith('Digest ')) {
        res.writeHead(401, {
          'www-authenticate': 'Digest realm="nvr", nonce="n1", qop="auth"'
        });
        res.end();
        return;
      }
      const p = req.url ?? '';
      res.writeHead(200, { 'content-type': 'application/xml' });
      if (p.endsWith('/deviceInfo')) {
        res.end(
          '<DeviceInfo><deviceName>NVR</deviceName><model>DS</model><firmwareVersion>4.0</firmwareVersion></DeviceInfo>'
        );
      } else if (p.endsWith('/status') && p.includes('System')) {
        res.end(
          '<DeviceStatus><deviceUpTime>100</deviceUpTime><MemoryList><Memory><memoryUsage>200</memoryUsage><memoryAvailable>800</memoryAvailable></Memory></MemoryList></DeviceStatus>'
        );
      } else if (p.endsWith('/Storage')) {
        res.end(
          '<Storage><hddList><hdd><id>1</id><status>ok</status><capacity>4000</capacity><freeSpace>2000</freeSpace><property>RW</property></hdd></hddList></Storage>'
        );
      } else if (p.endsWith('/channels')) {
        res.end(
          '<InputProxyChannelList><InputProxyChannel><id>1</id><name>Cam1</name><sourceInputPortDescriptor><ipAddress>192.168.88.50</ipAddress></sourceInputPortDescriptor></InputProxyChannel></InputProxyChannelList>'
        );
      } else if (p.endsWith('/channels/status')) {
        res.end(
          '<InputProxyChannelStatusList><InputProxyChannelStatus><id>1</id><online>true</online></InputProxyChannelStatus></InputProxyChannelStatusList>'
        );
      } else if (p.endsWith('/SMARTTest/status')) {
        res.end(
          '<SMARTTestStatus><temprature>41</temprature><powerOnDay>10</powerOnDay><selfEvaluaingStatus>ok</selfEvaluaingStatus><TestResult><attributeID>9</attributeID><rawValue>240</rawValue></TestResult></SMARTTestStatus>'
        );
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      NVR_ENABLED: 'true',
      NVR_HOST: `http://${hostPort}`,
      NVR_ISAPI_USER: 'admin',
      NVR_ISAPI_PASS: 'pass'
    });
    const payload = await collectNvr(settings);
    expect(payload.device_name).toBe('NVR');
    expect(payload.cameras_online).toBe(1);
    expect(payload.hdd.temp_c).toBe(41);
  });
});

describe('server/tplinkProtocol + tplinkClient mock RSA/AES server', () => {
  it('authorizes, fetches status & mesh nodes, logs out, and falls back to stale cache on failure', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 1024 });
    const jwk = publicKey.export({ format: 'jwk' });
    const modHex = Buffer.from(jwk.n ?? '', 'base64url').toString('hex');
    const expHex = Buffer.from(jwk.e ?? '', 'base64url').toString('hex');

    let failNext = false;
    let sessionKey = '';
    let sessionIv = '';
    const { hostPort } = await startServer((req, res) => {
      if (failNext) {
        res.writeHead(500);
        res.end('{}');
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const url = req.url ?? '';
        res.setHeader('content-type', 'application/json');
        if (url.includes('form=keys')) {
          res.end(JSON.stringify({ data: { password: [modHex, expHex] } }));
          return;
        }
        if (url.includes('form=auth')) {
          res.end(JSON.stringify({ data: { key: [modHex, expHex], seq: 100 } }));
          return;
        }
        if (url.includes('form=login')) {
          const signHex = body.get('sign') ?? '';
          const parts: string[] = [];
          for (let offset = 0; offset < signHex.length; offset += modHex.length) {
            parts.push(
              privateDecrypt(
                {
                  key: privateKey,
                  padding: constants.RSA_PKCS1_OAEP_PADDING,
                  oaepHash: 'sha1'
                },
                Buffer.from(signHex.slice(offset, offset + modHex.length), 'hex')
              ).toString('utf8')
            );
          }
          const decryptedSign = parts.join('');
          const keyM = /k=([^&]+)/.exec(decryptedSign);
          const ivM = /i=([^&]+)/.exec(decryptedSign);
          sessionKey = keyM?.[1] ?? '';
          sessionIv = ivM?.[1] ?? '';
          res.setHeader('set-cookie', 'sysauth=mockcookie; Path=/');
          const encStok = aesEncryptBase64(
            JSON.stringify({ success: true, data: { stok: 'mockstok' } }),
            Buffer.from(sessionKey, 'utf8'),
            Buffer.from(sessionIv, 'utf8')
          );
          res.end(JSON.stringify({ data: encStok }));
          return;
        }
        if (url.includes('form=all')) {
          const enc = body.get('data') ?? '';
          const dec = createDecipheriv(
            'aes-128-cbc',
            Buffer.from(sessionKey, 'utf8'),
            Buffer.from(sessionIv, 'utf8')
          );
          dec.update(Buffer.from(enc, 'base64'));
          dec.final();
          const data = aesEncryptBase64(
            JSON.stringify({
              cpu_usage: 0.25,
              mem_usage: 45,
              client_list: [
                {
                  mac: 'AA:BB:CC:DD:EE:01',
                  ip: '192.168.88.50',
                  hostname: 'Phone',
                  conn_type: '5G',
                  signal: -58
                }
              ]
            }),
            Buffer.from(sessionKey, 'utf8'),
            Buffer.from(sessionIv, 'utf8')
          );
          res.end(JSON.stringify({ data }));
          return;
        }
        if (url.includes('form=mesh_sclient_list_all')) {
          const data = aesEncryptBase64(
            JSON.stringify({
              data: [
                { name: 'MainAP', model: 'AX55', ip: '192.168.88.3', mac: 'AA:BB:CC:00:00:03' }
              ]
            }),
            Buffer.from(sessionKey, 'utf8'),
            Buffer.from(sessionIv, 'utf8')
          );
          res.end(JSON.stringify({ data }));
          return;
        }
        res.end(JSON.stringify({ data: {} }));
      });
    });

    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'true',
      TPLINK_HOST: hostPort,
      TPLINK_PASSWORD: 'pw'
    });
    expect(createHash('md5').update('pw').digest('hex')).toHaveLength(32);

    const client = new TplinkClient(settings);
    const ok = await client.poll();
    expect(ok.stale).toBe(false);
    expect(ok.aps).toHaveLength(1);
    expect(ok.clients).toHaveLength(1);

    failNext = true;
    const stale = await client.poll();
    expect(stale.stale).toBe(true);
    expect(stale.aps).toHaveLength(1);
    await client.shutdown();

    const direct = new TplinkRouterSGClient(hostPort, 'pw', 2);
    await direct.logout();
  });
});

describe('server/main topology HTML, assets, refresh, and CIDR', () => {
  it('serves /topology HTML, rejects traversal on /assets, handles POST /topology/refresh, and blocks disallowed CIDRs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'main-extra-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.db');
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      BRIDGE_DB_PATH: dbPath,
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      ALLOWED_CIDRS: '127.0.0.1/32,::1/128'
    });
    const db = new MetricsDB(dbPath, 7);
    db.open();
    const state = new BridgeState(
      settings,
      db,
      new SnmpClient(settings),
      new TplinkClient(settings)
    );
    state.rebuildTopology();

    const srv = createAppServer(settings, state);
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${String((srv.address() as AddressInfo).port)}`;

    const htmlRes = await fetch(`${base}/topology`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('cache-control')).toBe('private, no-cache');
    expect(htmlRes.headers.get('vary')).toContain('Cookie');
    const htmlBody = await htmlRes.text();
    expect(htmlBody).toContain('<div');
    expect(htmlBody).toContain('<style>');
    expect(htmlBody).not.toMatch(/<link\s+rel="stylesheet"/i);
    expect(htmlBody).toContain('data-auth-session="');
    const sessionAttrMatch = /data-auth-session="([^"]+)"/.exec(htmlBody);
    expect(sessionAttrMatch).not.toBeNull();
    const unauthSession = JSON.parse(
      (sessionAttrMatch?.[1] ?? '{}').replaceAll('&quot;', '"').replaceAll('&amp;', '&')
    ) as { authenticated: boolean; role: string | null };
    expect(unauthSession.authenticated).toBe(false);
    expect(unauthSession.role).toBeNull();

    const adminCookie = await loginTestAdmin(base);
    const authHtmlRes = await fetch(`${base}/topology`, { headers: { cookie: adminCookie } });
    expect(authHtmlRes.status).toBe(200);
    const authHtmlBody = await authHtmlRes.text();
    const authSessionMatch = /data-auth-session="([^"]+)"/.exec(authHtmlBody);
    const authSession = JSON.parse(
      (authSessionMatch?.[1] ?? '{}').replaceAll('&quot;', '"').replaceAll('&amp;', '&')
    ) as { authenticated: boolean; role: string | null; username: string | null };
    expect(authSession.authenticated).toBe(true);
    expect(authSession.role).toBe('admin');
    expect(authSession.username).toBe('testadmin');
    const refreshRes = await fetch(`${base}/topology/refresh`, {
      method: 'POST',
      headers: { cookie: adminCookie }
    });
    expect(refreshRes.status).toBe(200);
    const traversalRes = await fetch(`${base}/assets/..%2F..%2Fpackage.json`);
    expect(traversalRes.status).toBe(404);
    db.close();

    const blockedSettings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      BRIDGE_DB_PATH: dbPath,
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      ALLOWED_CIDRS: '10.0.0.0/8'
    });
    const db2 = new MetricsDB(dbPath, 7);
    db2.open();
    try {
      const state2 = new BridgeState(
        blockedSettings,
        db2,
        new SnmpClient(blockedSettings),
        new TplinkClient(blockedSettings)
      );
      const blockedSrv = createAppServer(blockedSettings, state2);
      servers.push(blockedSrv);
      await new Promise<void>((resolve) => blockedSrv.listen(0, '127.0.0.1', resolve));
      const blockedRes = await fetch(
        `http://127.0.0.1:${String((blockedSrv.address() as AddressInfo).port)}/topology/data`
      );
      expect(blockedRes.status).toBe(403);
    } finally {
      db2.close();
    }
  });
});

describe('server/snmpClient sysName piggybacking', () => {
  it('fetches OID_SYS_UPTIME and OID_SYS_NAME in a single snmpget call for routers and switches', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'snmp-piggyback-'));
    tempDirs.push(dir);
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      BRIDGE_DB_PATH: join(dir, 'metrics.db'),
      ROUTER_ENABLED: 'true',
      ROUTER_HOST: '192.168.88.1',
      ROUTER_SNMP_USER: 'mon',
      ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
      ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
      SWITCH_ENABLED: 'true',
      SWITCH_HOST: '192.168.88.2',
      SWITCH_SNMP_COMMUNITY: 'pub',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false'
    });
    const client = new SnmpClient(settings);
    client.setup();
    const getCalls: string[][] = [];
    vi.spyOn(
      client as unknown as { runCmd: (...a: unknown[]) => Promise<string> },
      'runCmd'
    ).mockImplementation(async (cmd: unknown, args: unknown) => {
      const argv = args as string[];
      if (cmd === 'snmpget') {
        getCalls.push(argv);
        if (argv.includes(OID_SYS_UPTIME) && argv.includes(OID_SYS_NAME)) {
          return `${OID_SYS_UPTIME} 123400\n${OID_SYS_NAME} "ITT-001386"\n`;
        }
        return `${OID_SYS_UPTIME} 123400\n`;
      }
      return '';
    });

    try {
      const r = await client.collectRouterMetrics('192.168.88.1', 'RouterOS');
      const s = await client.collectSwitchMetrics('192.168.88.2', '2c', 'CSS610-8G-2S+ SwOS');
      expect(r.uptime_sec).toBe(1234);
      expect(r.sys_name).toBe('ITT-001386');
      expect(s.uptime_sec).toBe(1234);
      expect(s.sys_name).toBe('ITT-001386');
      expect(
        getCalls.filter((a) => a.includes(OID_SYS_UPTIME) && a.includes(OID_SYS_NAME))
      ).toHaveLength(2);
    } finally {
      client.cleanup();
    }
  });
});
