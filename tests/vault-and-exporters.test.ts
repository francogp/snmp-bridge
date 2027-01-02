import { describe, expect, it } from 'vite-plus/test';

import { MetricsDB } from '../src/server/db.ts';
import { validateAndMergeVaultProfile } from '../src/server/vaultValidation.ts';
import { VAULT_PROTOCOLS } from '../src/shared/vault.ts';

describe('vault exporter protocol validation & v30 schema', () => {
  it('registers windows_exporter and node_exporter as first-class vault protocols', () => {
    expect(VAULT_PROTOCOLS).toContain('windows_exporter');
    expect(VAULT_PROTOCOLS).toContain('node_exporter');
  });

  it('validates exporter meta and optional paired user/pass secrets', () => {
    const ok = validateAndMergeVaultProfile({
      protocol: 'windows_exporter',
      binding_level: 'template',
      rawNodeId: null,
      rawLastIp: null,
      enabled: true,
      rawMeta: { scheme: 'https', port: 9182, verify_tls: false, timeout_sec: 5 },
      secretUpdates: {},
      existingMeta: {},
      existingSecrets: {},
      lanCidrs: []
    });
    expect(ok.meta.scheme).toBe('https');
    expect(ok.meta.port).toBe(9182);

    expect(() =>
      validateAndMergeVaultProfile({
        protocol: 'node_exporter',
        binding_level: 'template',
        rawNodeId: null,
        rawLastIp: null,
        enabled: true,
        rawMeta: { scheme: 'http', port: 9100 },
        secretUpdates: { user: 'only-user' },
        existingMeta: {},
        existingSecrets: {},
        lanCidrs: []
      })
    ).toThrow(/user|pass/i);
  });

  it('opens fresh SQLite DB at schema v30 with passive A1, exporter & SNMPv3 default profiles', () => {
    const db = new MetricsDB(':memory:', 7);
    db.open();
    try {
      const row = db
        .getConnection()
        .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
        .get() as { value: string } | undefined;
      expect(row?.value).toBe('30');

      const profileIds = new Set(db.listDeviceProfiles().map((p) => p.id));
      expect(profileIds.has('pc_windows_exporter')).toBe(true);
      expect(profileIds.has('laptop_windows_exporter')).toBe(true);
      expect(profileIds.has('server_linux_exporter')).toBe(true);
      expect(profileIds.has('nas_snmp_v3_linux')).toBe(true);
      expect(profileIds.has('nas_snmp_v3')).toBe(true);
      expect(profileIds.has('server_hypervisor_v3')).toBe(true);
      expect(profileIds.has('mikrotik_router_v3')).toBe(true);
      expect(profileIds.has('server_linux_v3')).toBe(true);
      expect(profileIds.has('bmc_snmp_v3')).toBe(true);
      expect(profileIds.has('printer_snmp_v3')).toBe(true);
      expect(profileIds.has('server_linux_full')).toBe(false);
      expect(profileIds.has('mobile_phone')).toBe(true);
      expect(profileIds.has('smart_tv')).toBe(true);
      expect(profileIds.has('ups_snmp_v2c')).toBe(true);
    } finally {
      db.close();
    }
  });
});
