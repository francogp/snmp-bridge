import { randomBytes } from 'node:crypto';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { assertNoLegacyCredentialEnvVars, loadSettings } from '../src/server/config.ts';
import { CredentialVault } from '../src/server/credentialVault.ts';
import { MetricsDB } from '../src/server/db.ts';
import { importEnvCredentialsIntoDb } from '../src/server/importEnvCredentials.ts';
import { materializeSettingsFromVault } from '../src/server/vaultRuntime.ts';
import { createTempDbFixture } from './helpers/tempDb.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';

function makeKey(): string {
  return randomBytes(32).toString('base64');
}

describe('Vault v23 config cutover & Homelab/CEVT env importer', () => {
  const { makeTempDbPath, cleanup } = createTempDbFixture('sb-import-test-');

  afterEach(() => {
    cleanup();
  });

  function openDb(): MetricsDB {
    const db = new MetricsDB(makeTempDbPath(), 7);
    db.open();
    return db;
  }

  it('rejects legacy credential env vars loudly without flagging kept polling intervals', () => {
    expect(() =>
      assertNoLegacyCredentialEnvVars({
        TPLINK_POLL_INTERVAL_SECONDS: '60',
        TPLINK_BACKOFF_SECONDS: '120',
        TPLINK_STALE_TTL_SECONDS: '300',
        NVR_POLL_INTERVAL_SECONDS: '300',
        PRINTER_POLL_INTERVAL_SECONDS: '300',
        TELEGRAM_LOG_MAX_ROWS: '1000',
        SNMP_PORT_OVERRIDES: '192.168.1.253:1161'
      })
    ).not.toThrow();

    expect(() =>
      assertNoLegacyCredentialEnvVars({
        ROUTER_SNMP_AUTH_PASS: 'secret',
        TPLINK_PASSWORD: 'secret',
        WIN_EXPORTER_ENABLED: 'true',
        WIN_EXPORTER_PORT: '9182',
        NODE_EXPORTER_ENABLED: 'true',
        NODE_EXPORTER_PORT: '9100',
        HW_EXPORTER_PORT: '9999'
      })
    ).toThrow(
      /ROUTER_SNMP_AUTH_PASS.*TPLINK_PASSWORD.*WIN_EXPORTER_ENABLED.*WIN_EXPORTER_PORT.*NODE_EXPORTER_ENABLED.*NODE_EXPORTER_PORT.*HW_EXPORTER_PORT/
    );

    const settings = loadSettings({
      BRIDGE_API_KEY: 'a-very-strong-test-api-key-123456',
      LAN_CIDRS: '192.168.0.0/24,192.168.1.0/24',
      ...TEST_AUTH_ENV
    });
    expect(settings.routerEnabled).toBe(false);
    expect(settings.switchEnabled).toBe(false);
    expect(settings.tplinkEnabled).toBe(false);
    expect(settings.nvrEnabled).toBe(false);
    expect(settings.printerEnabled).toBe(false);
    expect(settings.telegramEnabled).toBe(false);
    expect(settings.sensor.enabled).toBe(false);
    expect(settings.winExporter.enabled).toBe(false);
    expect(settings.nodeExporter.enabled).toBe(false);
  });

  it('imports a full CEVT-like multi-host/override .env (synthetic secrets) into v23 templates & node overrides', () => {
    const db = openDb();
    try {
      const vaultKey = makeKey();
      const cevtEnv: NodeJS.ProcessEnv = {
        VAULT_MASTER_KEY: vaultKey,
        LAN_CIDRS:
          '192.168.0.0/24,192.168.1.0/24,192.168.88.0/24,192.168.100.0/24,181.98.22.144/28',
        ROUTER_ENABLED: 'true',
        ROUTER_HOST: '192.168.0.1',
        ROUTER_NAME: 'Oficina-CEVT',
        ROUTER_SNMP_USER: 'cevt-v3',
        ROUTER_SNMP_AUTH_PROTO: 'SHA',
        ROUTER_SNMP_AUTH_PASS: 'AuthPass-Cevt-01',
        ROUTER_SNMP_PRIV_PROTO: 'AES',
        ROUTER_SNMP_PRIV_PASS: 'PrivPass-Cevt-01',
        SWITCH_ENABLED: 'true',
        SWITCH_HOST: '192.168.1.171',
        SWITCH_NAME: 'DC-CORE-000973',
        SWITCH_SNMP_COMMUNITY: 'cevt_ro',
        SWOS_HTTP_USER: 'admin',
        SWOS_HTTP_PASS: 'SwosPass-Cevt-01',
        SNMP_CREDENTIAL_OVERRIDES: JSON.stringify({
          '192.168.100.9': {
            version: '3',
            user: 'ucm_v3',
            authProto: 'SHA',
            authPass: 'UcmAuthPass99',
            privProto: 'AES',
            privPass: 'UcmPrivPass99',
            port: 161
          }
        }),
        ROUTER_REST_ENABLED: 'true',
        ROUTER_REST_URL: 'https://192.168.0.1:8443,https://192.168.88.1:8443',
        ROUTER_REST_USER: 'snmp-bridge',
        ROUTER_REST_PASS: 'RestPass-Cevt-01',
        ROUTER_REST_VERIFY_TLS: 'false',
        ROUTER_REST_TIMEOUT_SECONDS: '12',
        TPLINK_ENABLED: 'true',
        TPLINK_HOST: 'https://181.98.22.153,http://192.168.0.239',
        TPLINK_PASSWORD: 'TplinkPass-Cevt-01',
        TPLINK_TLS_INSECURE: 'true',
        NVR_ENABLED: 'false',
        NVR_HOST: '192.168.1.34',
        PRINTER_ENABLED: 'true',
        PRINTER_HOSTS: '192.168.1.158,192.168.1.127',
        PRINTER_SNMP_COMMUNITY: 'shared_prt',
        PRINTER_SNMP_CREDENTIALS: JSON.stringify({
          '192.168.1.158': { version: '2c', community: 'public', port: 161 },
          '192.168.1.127': {
            version: '3',
            user: 'prt_v3',
            authProto: 'SHA-256',
            authPass: 'PrtAuthPass99',
            privProto: 'AES-128',
            privPass: 'PrtPrivPass99',
            port: 161
          }
        }),
        TELEGRAM_ENABLED: 'true',
        TELEGRAM_BOT_TOKEN: '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ012345',
        TELEGRAM_PROTECT_CONTENT: 'true',
        TELEGRAM_TIMEOUT_SECONDS: '15',
        TELEGRAM_HOLD_DOWN_SECONDS: '90',
        TELEGRAM_COOLDOWN_SECONDS: '600',
        SENSOR_TOKENS: 'cevt-dc:0123456789abcdef0123456789abcdef',
        ALLOWED_DHCP_SERVERS: '192.168.0.0/24=192.168.0.1,192.168.100.0/24=192.168.100.1'
      };

      const dry = importEnvCredentialsIntoDb(db.getConnection(), cevtEnv, { dryRun: true });
      expect(dry.dryRun).toBe(true);
      expect(dry.counts.snmp_v3).toBeGreaterThanOrEqual(2);
      expect(dry.counts.snmp_v2c).toBeGreaterThanOrEqual(2);
      expect(dry.counts.sensor_tokens).toBe(1);

      const real = importEnvCredentialsIntoDb(db.getConnection(), cevtEnv);
      expect(real.dryRun).toBe(false);

      const vault = new CredentialVault(db.getConnection(), vaultKey);
      vault.rewrapAllIfNeeded();
      const base = loadSettings({
        BRIDGE_API_KEY: 'a-very-strong-test-api-key-123456',
        LAN_CIDRS: cevtEnv.LAN_CIDRS,
        AUTH_ADMIN_USER: 'testadmin',
        AUTH_ADMIN_PASS: 'StrongAdminPass!99',
        VAULT_MASTER_KEY: vaultKey
      });
      const live = materializeSettingsFromVault(base, vault, db.getSensorDhcpAllowlist());

      expect(live.routerEnabled).toBe(true);
      expect(live.routerHost).toBe('192.168.0.1');
      expect(live.switchHost).toBe('192.168.1.171');
      expect(live.swosHttpUser).toBe('admin');
      expect(live.snmpCredentialOverrides.get('192.168.100.9')?.version).toBe('3');
      expect(live.tplinkHosts).toEqual(['https://181.98.22.153', 'http://192.168.0.239']);
      expect(live.tplinkTlsInsecure).toBe(true);
      expect(live.nvrEnabled).toBe(false);
      expect(live.printerEnabled).toBe(true);
      expect(live.printerHosts).toEqual([]);
      expect(live.printerTargets).toEqual([]);
      expect(live.snmpCredentialOverrides.get('192.168.100.9')?.version).toBe('3');
      expect(live.snmpCredentialOverrides.get('192.168.1.158')).toEqual({
        version: '2c',
        community: 'public',
        port: 161
      });
      const prtV3 = live.snmpCredentialOverrides.get('192.168.1.127');
      expect(prtV3?.version).toBe('3');
      if (prtV3?.version === '3') expect(prtV3.user).toBe('prt_v3');
      expect(live.telegramEnabled).toBe(true);
      expect(live.telegramHoldDownSeconds).toBe(90);
      expect(live.sensor.enabled).toBe(true);
      expect(vault.verifySensorTokenHash('cevt-dc', '0123456789abcdef0123456789abcdef')).toBe(true);
      expect(live.sensor.allowedDhcpServers).toHaveLength(2);
      // ROUTER_NAME / SWITCH_NAME discarded (never stored in meta)
      const allProfiles = vault.listProfiles();
      expect(JSON.stringify(allProfiles)).not.toContain('Oficina-CEVT');
      expect(JSON.stringify(allProfiles)).not.toContain('DC-CORE-000973');
      // Global templates must never store device-specific host/hosts/urls
      for (const tpl of allProfiles.filter((p) => p.binding_level === 'template')) {
        expect(tpl.meta_non_secret.host).toBeUndefined();
        expect(tpl.meta_non_secret.hosts).toBeUndefined();
        expect(tpl.meta_non_secret.urls).toBeUndefined();
      }
      vault.dispose();
    } finally {
      db.close();
    }
  });

  it.each<{
    readonly caseId: string;
    readonly env: NodeJS.ProcessEnv;
    readonly expectedBindingsByIp: ReadonlyArray<{
      readonly ip: string;
      readonly enabledProtocols: readonly string[];
    }>;
  }>([
    {
      caseId: 'Homelab (synthetic): router v3+REST, switch v2c, TP-Link controller, NVR https',
      env: {
        VAULT_MASTER_KEY: '',
        LAN_CIDRS: '192.168.88.0/24',
        ROUTER_ENABLED: 'true',
        ROUTER_HOST: '192.168.88.1',
        ROUTER_SNMP_USER: 'hl_v3',
        ROUTER_SNMP_AUTH_PASS: 'SynthAuth!01',
        ROUTER_SNMP_PRIV_PASS: 'SynthPriv!01',
        SWITCH_ENABLED: 'true',
        SWITCH_HOST: '192.168.88.2',
        SWITCH_SNMP_COMMUNITY: 'hl_ro',
        ROUTER_REST_ENABLED: 'true',
        ROUTER_REST_URL: 'https://192.168.88.1:8443',
        ROUTER_REST_USER: 'rest_u',
        ROUTER_REST_PASS: 'SynthRest!01',
        TPLINK_ENABLED: 'true',
        TPLINK_HOST: 'http://192.168.88.3',
        TPLINK_PASSWORD: 'SynthTp!01',
        NVR_ENABLED: 'true',
        NVR_HOST: 'https://192.168.88.34',
        NVR_ISAPI_USER: 'nvr_u',
        NVR_ISAPI_PASS: 'SynthNvr!01',
        ALLOWED_DHCP_SERVERS: '192.168.88.0/24=192.168.88.1'
      },
      expectedBindingsByIp: [
        { ip: '192.168.88.1', enabledProtocols: ['snmp_v3', 'router_rest'] },
        { ip: '192.168.88.2', enabledProtocols: ['snmp_v2c'] },
        { ip: '192.168.88.3', enabledProtocols: ['tplink'] },
        { ip: '192.168.88.34', enabledProtocols: ['nvr_isapi'] },
        { ip: '192.168.88.4', enabledProtocols: [] } // EasyMesh satellite is polled via controller .3
      ]
    },
    {
      caseId:
        'CEVT multi-site (synthetic): 2 REST routers, 2 TP-Link controllers, 2 printer overrides',
      env: {
        VAULT_MASTER_KEY: '',
        LAN_CIDRS: '192.168.0.0/24,192.168.1.0/24,192.168.88.0/24,192.168.100.0/24',
        ROUTER_ENABLED: 'true',
        ROUTER_HOST: '192.168.0.1',
        ROUTER_SNMP_USER: 'cevt_v3',
        ROUTER_SNMP_AUTH_PASS: 'SynthCevtAuth!02',
        ROUTER_SNMP_PRIV_PASS: 'SynthCevtPriv!02',
        SWITCH_ENABLED: 'true',
        SWITCH_HOST: '192.168.1.171',
        SWITCH_SNMP_COMMUNITY: 'cevt_sw_ro',
        ROUTER_REST_ENABLED: 'true',
        ROUTER_REST_URL: 'https://192.168.0.1:8443,https://192.168.88.1:8443',
        ROUTER_REST_USER: 'cevt_rest',
        ROUTER_REST_PASS: 'SynthCevtRest!02',
        TPLINK_ENABLED: 'true',
        TPLINK_HOST: 'http://192.168.0.239,http://192.168.1.240',
        TPLINK_PASSWORD: 'SynthCevtTp!02',
        PRINTER_ENABLED: 'true',
        PRINTER_HOSTS: '192.168.1.158,192.168.1.127',
        PRINTER_SNMP_COMMUNITY: 'cevt_prt_ro',
        PRINTER_SNMP_CREDENTIALS: JSON.stringify({
          '192.168.1.127': {
            version: '3',
            user: 'prt_v3',
            authProto: 'SHA-256',
            authPass: 'SynthPrtAuth!02',
            privProto: 'AES-128',
            privPass: 'SynthPrtPriv!02',
            port: 161
          }
        })
      },
      expectedBindingsByIp: [
        { ip: '192.168.0.1', enabledProtocols: ['snmp_v3', 'router_rest'] },
        { ip: '192.168.88.1', enabledProtocols: ['router_rest'] },
        { ip: '192.168.1.171', enabledProtocols: ['snmp_v2c'] },
        { ip: '192.168.0.239', enabledProtocols: ['tplink'] },
        { ip: '192.168.1.240', enabledProtocols: ['tplink'] },
        { ip: '192.168.1.158', enabledProtocols: ['snmp_v2c'] },
        { ip: '192.168.1.127', enabledProtocols: ['snmp_v3', 'snmp_v2c'] }
      ]
    },
    {
      caseId: 'Minimal switch-only (synthetic): no router, no TP-Link, no NVR',
      env: {
        VAULT_MASTER_KEY: '',
        LAN_CIDRS: '10.0.0.0/24',
        SWITCH_ENABLED: 'true',
        SWITCH_HOST: '10.0.0.2',
        SWITCH_SNMP_COMMUNITY: 'min_ro'
      },
      expectedBindingsByIp: [
        { ip: '10.0.0.2', enabledProtocols: ['snmp_v2c'] },
        { ip: '10.0.0.1', enabledProtocols: [] }
      ]
    }
  ])('env import matrix: $caseId', (row) => {
    const db = openDb();
    try {
      const key = makeKey();
      const env = { ...row.env, VAULT_MASTER_KEY: key };
      importEnvCredentialsIntoDb(db.getConnection(), env);
      const vault = new CredentialVault(db.getConnection(), key);
      vault.rewrapAllIfNeeded();

      // 1. Every global template is strictly pure (zero host/hosts/urls)
      for (const tpl of vault.listProfiles({ level: 'template' })) {
        expect(tpl.meta_non_secret.host).toBeUndefined();
        expect(tpl.meta_non_secret.hosts).toBeUndefined();
        expect(tpl.meta_non_secret.urls).toBeUndefined();
      }

      // 2. Each IP only has its exact enabled protocols (never auto-enabling unrelated templates)
      //    and target-only rows (no secret/param override) MUST report source === 'template'.
      for (const check of row.expectedBindingsByIp) {
        const bindings = vault.listNodeProtocolBindings(`ip:${check.ip}`, check.ip);
        const enabled = bindings
          .filter((b) => b.enabled)
          .map((b) => b.protocol)
          .sort();
        expect(enabled).toEqual([...check.enabledProtocols].sort());
        if (row.caseId.startsWith('Homelab') && check.ip === '192.168.88.3') {
          expect(bindings.find((b) => b.protocol === 'tplink')?.source).toBe('template');
        }
      }

      vault.dispose();
    } finally {
      db.close();
    }
  });

  it('preserves SWITCH_SNMP_COMMUNITY on global snmp_v2c template when PRINTER_HOSTS is empty', () => {
    const db = openDb();
    try {
      const key = makeKey();
      importEnvCredentialsIntoDb(db.getConnection(), {
        VAULT_MASTER_KEY: key,
        LAN_CIDRS: '192.168.88.0/24',
        SWITCH_ENABLED: 'true',
        SWITCH_HOST: '192.168.88.2',
        SWITCH_SNMP_COMMUNITY: 'real-switch-comm-23chars',
        PRINTER_ENABLED: 'true',
        PRINTER_HOSTS: '',
        PRINTER_SNMP_COMMUNITY: 'public'
      });
      const vault = new CredentialVault(db.getConnection(), key);
      vault.rewrapAllIfNeeded();
      const tpl = vault.getTemplateProfile('snmp_v2c');
      expect(tpl?.secrets.community).toBe('real-switch-comm-23chars');
      vault.dispose();
    } finally {
      db.close();
    }
  });

  it('enables printer collector without populating printerHosts/printerTargets when only a per-node snmp_v2c override exists', () => {
    const db = openDb();
    try {
      const key = makeKey();
      importEnvCredentialsIntoDb(db.getConnection(), {
        VAULT_MASTER_KEY: key,
        LAN_CIDRS: '192.168.88.0/24',
        SWITCH_ENABLED: 'false',
        SNMP_CREDENTIAL_OVERRIDES: JSON.stringify({
          '192.168.88.40': { version: '2c', community: 'public', port: 161 }
        })
      });
      const vault = new CredentialVault(db.getConnection(), key);
      vault.rewrapAllIfNeeded();
      const base = loadSettings({
        BRIDGE_API_KEY: 'a-very-strong-test-api-key-123456',
        LAN_CIDRS: '192.168.88.0/24',
        AUTH_ADMIN_USER: 'testadmin',
        AUTH_ADMIN_PASS: 'StrongAdminPass!99',
        VAULT_MASTER_KEY: key
      });
      const live = materializeSettingsFromVault(base, vault, []);
      expect(live.switchEnabled).toBe(false);
      expect(live.printerEnabled).toBe(true);
      expect(live.printerSnmpCommunity).toBe('');
      expect(live.printerHosts).toEqual([]);
      expect(live.printerTargets).toEqual([]);
      expect(live.snmpCredentialOverrides.get('192.168.88.40')).toEqual({
        version: '2c',
        community: 'public',
        port: 161
      });
      vault.dispose();
    } finally {
      db.close();
    }
  });
});
