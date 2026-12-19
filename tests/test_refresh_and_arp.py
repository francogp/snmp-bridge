import asyncio
import ipaddress
import unittest
from unittest.mock import AsyncMock

from app.config import Settings
from app.poller import BridgeState


def _make_settings(**overrides) -> Settings:
    defaults = dict(
        bind_host="127.0.0.1",
        port=8010,
        api_key="test-key",
        lan_cidr=ipaddress.ip_network("192.168.88.0/24"),
        allowed_cidrs=(ipaddress.ip_network("192.168.88.0/24"),),
        frame_ancestors="http://127.0.0.1:8080",
        rdns_enabled=False,
        log_level="INFO",
        snmp_metrics_interval=30,
        snmp_topo_interval=180,
        tplink_poll_interval=60,
        topology_ui_refresh=30,
        snmp_timeout=5,
        snmp_retries=1,
        snmp_bulk_max_rep=15,
        switch_use_getbulk=True,
        db_path=":memory:",
        retention_days=7,
        db_cleanup_interval=3600,
        router_enabled=True,
        router_name="MikroTik-Franco",
        router_host="192.168.88.1",
        router_snmp_user="u",
        router_snmp_auth_proto="SHA",
        router_snmp_auth_pass="p",
        router_snmp_priv_proto="AES",
        router_snmp_priv_pass="p",
        switch_enabled=False,
        switch_name="Switch",
        switch_host="192.168.88.2",
        switch_snmp_community="c",
        tplink_enabled=True,
        tplink_host="http://192.168.88.32",
        tplink_password="pw",
        tplink_timeout=10,
        tplink_backoff=120,
        tplink_stale_ttl=300,
        nvr_enabled=False,
        nvr_host="",
        nvr_poll_interval=300,
        nvr_timeout=5,
        nvr_isapi_user="",
        nvr_isapi_pass="",
        nvr_isapi_verify_tls=False,
        router_rest_enabled=False,
        router_rest_url="https://192.168.88.1",
        router_rest_user="",
        router_rest_pass="",
        router_rest_verify_tls=False,
        router_rest_timeout=5,
        win_exporter_enabled=False,
        win_exporter_port=9182,
        hw_exporter_port=9888,
    )
    defaults.update(overrides)
    return Settings(**defaults)


class _DummyDB:
    async def write_router_sample(self, *args, **kwargs):
        pass

    async def write_device_sample(self, *args, **kwargs):
        pass

    async def write_interface_samples(self, *args, **kwargs):
        pass

    async def cleanup_old(self):
        return 0


class _DummySNMP:
    async def collect_router_metrics(self):
        return {"uptime_sec": 100, "cpu_pct": 1.0, "mem_used_pct": 30.0, "interfaces": []}

    async def collect_router_topo(self):
        return {"router_macs": [], "arp": [], "default_wan_if_indices": []}

    async def probe_host_snmpv3(self, _ip):
        return None


class _DummyTplink:
    def __init__(self):
        self.collect = AsyncMock(return_value={
            "controller_name": "Archer BE400",
            "nodes": [],
            "backhaul": {},
            "backhaul_macs": [],
            "node_macs": [],
            "clients": [],
        })


class TestArpFallbackAndForceRefresh(unittest.TestCase):
    def test_arp_fallback_uses_router_parent_and_arp_status(self):
        state = BridgeState(_make_settings(), _DummyDB(), _DummySNMP(), _DummyTplink())
        state.router_topo = {
            "router_macs": [],
            "arp": [{"mac": "60:E9:AA:54:15:AF", "ip": "192.168.88.27"}],
            "default_wan_if_indices": [],
        }
        state.wifi_data = {
            "controller_name": "Archer BE400",
            "nodes": [
                {"name": "Archer BE400", "role": "main_router", "ip": "192.168.88.32", "mac": "68:7F:F0:6B:3E:0C"},
            ],
            "backhaul": {},
            "backhaul_macs": [],
            "node_macs": ["68:7F:F0:6B:3E:0C"],
            "clients": [],
        }
        state.wifi_online = True
        state.rebuild_topology()

        arp_node = next(n for n in state.topology["nodes"] if n["id"] == "arp:60:E9:AA:54:15:AF")
        self.assertEqual(arp_node["status"], "arp")
        self.assertEqual(arp_node["source"], "arp_fallback")

        arp_link = next(l for l in state.topology["links"] if l["target"] == "arp:60:E9:AA:54:15:AF")
        self.assertEqual(arp_link["source"], "router")
        self.assertEqual(arp_link["status"], "arp")
        self.assertEqual(arp_link["label"], "Caché ARP")

    def test_force_refresh_cooldown_and_force_wifi(self):
        tplink = _DummyTplink()
        state = BridgeState(_make_settings(), _DummyDB(), _DummySNMP(), tplink)
        state._wifi_backoff_until = 999999999.0

        async def _run():
            res1 = await state.force_refresh()
            self.assertTrue(res1["triggered"])
            self.assertEqual(res1["cooldown_seconds"], 0)
            tplink.collect.assert_awaited_once_with(force=True)
            self.assertEqual(state._wifi_backoff_until, 0.0)

            res2 = await state.force_refresh()
            self.assertFalse(res2["triggered"])
            self.assertGreaterEqual(res2["cooldown_seconds"], 1)

        asyncio.run(_run())


if __name__ == "__main__":
    unittest.main()
