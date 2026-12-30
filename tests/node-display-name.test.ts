import { describe, expect, it } from 'vite-plus/test';

import {
  DEFAULT_NODE_NAME_ORDER,
  isNodeNamePreference,
  isValidNodeNameOrder,
  resolveDisplayNodeName,
  resolveEffectiveNameSource,
  resolveNodeNameCandidates
} from '../src/shared/nodeDisplayName.ts';
import type { TopologyNode } from '../src/shared/types.ts';

function makeNode(overrides: Partial<TopologyNode> = {}): TopologyNode {
  return {
    id: 'dev:b0:78:39:d2:a6:9a',
    type: 'wifi_client',
    name: 'net_ac_A69A',
    ip: '192.168.88.6',
    mac: 'B0:78:39:D2:A6:9A',
    host_name: 'net_ac_A69A',
    router_comment: 'Aire - Sala PC (Surrey 619GIQ1201F)',
    ...overrides
  };
}

describe('nodeDisplayName', () => {
  it('defines default order custom -> router -> host', () => {
    expect(DEFAULT_NODE_NAME_ORDER).toEqual(['custom', 'router', 'host']);
  });

  it('validates name preferences strictly', () => {
    expect(isNodeNamePreference('auto')).toBe(true);
    expect(isNodeNamePreference('custom')).toBe(true);
    expect(isNodeNamePreference('router')).toBe(true);
    expect(isNodeNamePreference('host')).toBe(true);
    expect(isNodeNamePreference('fallback')).toBe(false);
    expect(isNodeNamePreference('')).toBe(false);
    expect(isNodeNamePreference(null)).toBe(false);
  });

  it('validates all 6 permutations of name order and rejects invalid arrays', () => {
    const valid = [
      ['custom', 'router', 'host'],
      ['custom', 'host', 'router'],
      ['router', 'custom', 'host'],
      ['router', 'host', 'custom'],
      ['host', 'custom', 'router'],
      ['host', 'router', 'custom']
    ];
    for (const order of valid) {
      expect(isValidNodeNameOrder(order)).toBe(true);
    }
    expect(isValidNodeNameOrder(['custom', 'router'])).toBe(false);
    expect(isValidNodeNameOrder(['custom', 'custom', 'host'])).toBe(false);
    expect(isValidNodeNameOrder(['custom', 'router', 'host', 'auto'])).toBe(false);
    expect(isValidNodeNameOrder('custom,router,host')).toBe(false);
    expect(isValidNodeNameOrder(null)).toBe(false);
  });

  it('extracts trimmed candidates', () => {
    const node = makeNode({
      custom_name: '  Aire PC  ',
      router_comment: '  Aire - Sala PC  ',
      host_name: '  net_ac_A69A  '
    });
    expect(resolveNodeNameCandidates(node)).toEqual({
      custom: 'Aire PC',
      router: 'Aire - Sala PC',
      host: 'net_ac_A69A'
    });
  });

  it('resolves default order custom > router > host in auto mode', () => {
    const aire = makeNode();
    expect(resolveEffectiveNameSource(aire)).toEqual({
      source: 'router',
      name: 'Aire - Sala PC (Surrey 619GIQ1201F)',
      isAuto: true
    });

    const withCustom = makeNode({ custom_name: 'Aire Estudio' });
    expect(resolveEffectiveNameSource(withCustom)).toEqual({
      source: 'custom',
      name: 'Aire Estudio',
      isAuto: true
    });

    const onlyHost = makeNode({ router_comment: null, custom_name: null });
    expect(resolveEffectiveNameSource(onlyHost)).toEqual({
      source: 'host',
      name: 'net_ac_A69A',
      isAuto: true
    });
  });

  it('respects explicit per-node name_source override and falls back cleanly when empty', () => {
    const forcedHost = makeNode({ name_source: 'host' });
    expect(resolveEffectiveNameSource(forcedHost)).toEqual({
      source: 'host',
      name: 'net_ac_A69A',
      isAuto: false
    });
    expect(resolveDisplayNodeName(forcedHost)).toBe('net_ac_A69A');

    // custom_name cleared while name_source='custom' -> falls back to order
    const clearedCustom = makeNode({ name_source: 'custom', custom_name: '' });
    expect(resolveEffectiveNameSource(clearedCustom)).toEqual({
      source: 'router',
      name: 'Aire - Sala PC (Surrey 619GIQ1201F)',
      isAuto: false
    });
  });

  it('respects custom global order in auto mode', () => {
    const node = makeNode({ custom_name: 'Local Aire' });
    expect(resolveEffectiveNameSource(node, ['host', 'router', 'custom'])).toEqual({
      source: 'host',
      name: 'net_ac_A69A',
      isAuto: true
    });
    expect(resolveEffectiveNameSource(node, ['router', 'custom', 'host'])).toEqual({
      source: 'router',
      name: 'Aire - Sala PC (Surrey 619GIQ1201F)',
      isAuto: true
    });
  });

  it('falls back to parent_tag -> ip -> mac -> id when all candidates are empty', () => {
    const base = {
      custom_name: '',
      router_comment: '',
      host_name: ''
    };
    expect(resolveEffectiveNameSource(makeNode({ ...base, parent_tag: 'Aire Port' }))).toEqual({
      source: 'fallback',
      name: 'Aire Port',
      isAuto: true
    });
    expect(resolveEffectiveNameSource(makeNode({ ...base, parent_tag: null }))).toEqual({
      source: 'fallback',
      name: '192.168.88.6',
      isAuto: true
    });
    expect(resolveEffectiveNameSource(makeNode({ ...base, parent_tag: null, ip: null }))).toEqual({
      source: 'fallback',
      name: 'B0:78:39:D2:A6:9A',
      isAuto: true
    });
    expect(
      resolveEffectiveNameSource(makeNode({ ...base, parent_tag: null, ip: null, mac: null }))
    ).toEqual({
      source: 'fallback',
      name: 'dev:b0:78:39:d2:a6:9a',
      isAuto: true
    });
  });
});
