// @vitest-environment jsdom
import { describe, expect, it } from 'vite-plus/test';

import type { DbOfflineNode } from '../src/server/db.ts';
import { appendRetainedOfflineNodes } from '../src/server/topologyRetained.ts';
import type { TopologyLink, TopologyNode } from '../src/shared/types.ts';
import { renderTopologyLink } from '../src/ui/rendererLinks.ts';

function makeSvgGroup(): SVGGElement {
  return document.createElementNS('http://www.w3.org/2000/svg', 'g');
}

describe('Ghost hub exclusion in retained offline nodes', () => {
  it('ignores persisted ephemeral positional hub rows when assembling retained offline nodes', () => {
    const seen = new Set<string>(['sw:core', 'sw:aruba']);
    const nodes: TopologyNode[] = [
      { id: 'sw:core', name: 'DC-CORE-000973', type: 'switch', status: 'up' },
      { id: 'sw:aruba', name: 'ARUBA-001359', type: 'switch', status: 'up' }
    ];
    const links: TopologyLink[] = [
      { source: 'sw:core', target: 'sw:aruba', label: 'Ether 16', status: 'up' }
    ];
    const offlineNodes = new Map<string, DbOfflineNode>([
      [
        'hub:sw:core:if16',
        {
          node_id: 'hub:sw:core:if16',
          name: 'ARUBA-001359',
          node_type: 'hub',
          ip: null,
          mac: null,
          vendor: null,
          parent_id: 'sw:core',
          parent_label: 'Ether 16',
          last_online_ts: 1000,
          offline_since_ts: 1000
        }
      ],
      [
        'host:aa:bb:cc:dd:ee:ff',
        {
          node_id: 'host:aa:bb:cc:dd:ee:ff',
          name: 'PC-REAL',
          node_type: 'host',
          ip: '192.168.0.50',
          mac: 'aa:bb:cc:dd:ee:ff',
          vendor: 'Dell',
          parent_id: 'sw:core',
          parent_label: 'Ether 5',
          last_online_ts: 1000,
          offline_since_ts: 1000
        }
      ]
    ]);

    appendRetainedOfflineNodes(
      {
        settings: { offlineRetentionHours: 72 },
        offlineNodes,
        nowTs: 1100
      },
      seen,
      nodes,
      links,
      'sw:core'
    );

    expect(nodes.some((n) => n.id === 'hub:sw:core:if16')).toBe(false);
    expect(nodes.some((n) => n.id === 'host:aa:bb:cc:dd:ee:ff')).toBe(true);
  });
});

describe('Router child Ethernet port pill rendering', () => {
  it('draws the port label pill on links whose target is a child router', () => {
    const linkLayer = makeSvgGroup();
    const labelLayer = makeSvgGroup();
    const srcNode: TopologyNode = {
      id: 'sw:core',
      name: 'DC-CORE-000973',
      type: 'switch',
      status: 'up'
    };
    const tgtNode: TopologyNode = {
      id: 'router:tel',
      name: 'MED-TEL-001218',
      type: 'router',
      ip: '192.168.100.5',
      status: 'up'
    };
    const link: TopologyLink = {
      source: srcNode.id,
      target: tgtNode.id,
      label: 'Port1',
      status: 'up'
    };

    renderTopologyLink(
      linkLayer,
      labelLayer,
      link,
      { x: 0, y: 0 },
      { x: 200, y: 160 },
      srcNode,
      tgtNode
    );

    expect(labelLayer.textContent).toContain('Ether 1');
  });
});
