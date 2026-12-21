import ipaddress
import os
import tempfile
import unittest
from unittest.mock import patch

from app.config import load_settings
from app.db import MetricsDB
from app.poller import infer_multi_device_tree
from app.snmp_client import (
    classify_device_capabilities,
    format_switch_port_name,
    parse_lldp_rem_rows,
)


class TestAutoDiscoveryConfig(unittest.TestCase):
    def test_multi_subnet_and_optional_seeds(self):
        env = {
            "BRIDGE_API_KEY": "a" * 32,
            "LAN_CIDRS": "192.168.0.0/24,192.168.1.0/24,192.168.100.0/24",
            "ROUTER_ENABLED": "true",
            "ROUTER_SNMP_USER": "u",
            "ROUTER_SNMP_AUTH_PASS": "ap",
            "ROUTER_SNMP_PRIV_PASS": "pp",
            "SWITCH_ENABLED": "true",
            "SWITCH_SNMP_COMMUNITY": "comm",
            "SITE_NAME": "CEVT",
        }
        with patch.dict(os.environ, env, clear=True):
            s = load_settings()
        self.assertEqual(s.site_name, "CEVT")
        self.assertEqual(s.router_host, "")
        self.assertEqual(s.switch_host, "")
        self.assertEqual(
            s.effective_lan_cidrs,
            (
                ipaddress.ip_network("192.168.0.0/24"),
                ipaddress.ip_network("192.168.1.0/24"),
                ipaddress.ip_network("192.168.100.0/24"),
            ),
        )
        self.assertEqual(s.lan_cidr, ipaddress.ip_network("192.168.0.0/24"))
        self.assertTrue(s.has_v3_creds)
        self.assertTrue(s.has_v2_creds)


class TestDeviceClassificationAndPorts(unittest.TestCase):
    def test_linux_docker_host_not_router(self):
        c = classify_device_capabilities("srv-docker", "Linux srv 6.8.0 x86_64", 1, 0, False)
        self.assertEqual(c["role"], "host")
        self.assertTrue(c["l3_forwarder"])

    def test_routeros_core_router(self):
        c = classify_device_capabilities("Oficina-CEVT", "RouterOS CCR2116-12G-4S+", 1, 12, True)
        self.assertEqual(c["role"], "router")
        self.assertTrue(c["l2_bridge"])

    def test_routeros_crs_switch_without_default_route(self):
        c = classify_device_capabilities("CRS-L2", "RouterOS CRS326-24G-2S+", 1, 26, False)
        self.assertEqual(c["role"], "switch")
        self.assertTrue(c["l3_forwarder"])
        self.assertTrue(c["l2_bridge"])

    def test_swos_port_naming_multi_model(self):
        self.assertEqual(format_switch_port_name(18, "PERSONAL-3", "PERSONAL-3", "SwOS CSS326-24G-2S+")[0], "Port18")
        self.assertEqual(format_switch_port_name(25, "UPLINK", "UPLINK", "SwOS CSS326-24G-2S+")[0], "SFP1")
        self.assertEqual(format_switch_port_name(10, "SFP9", "SFP9", "SwOS CRS317-1G-16S+")[0], "SFP9")
        self.assertEqual(format_switch_port_name(9, "UPLINK", "UPLINK", "SwOS CSS610-8G-2S+")[0], "SFP1")

    def test_native_vendor_port_names_preserved(self):
        phys, _lbl, disp = format_switch_port_name(24, "LAB", "gi24", "CBS250-24T-4G")
        self.assertEqual(phys, "gi24")
        self.assertEqual(disp, "gi24 (LAB)")
        phys2, _, _ = format_switch_port_name(15, "1/15", "1/15", "Aruba 1960")
        self.assertEqual(phys2, "1/15")


class TestLldpAndTreeInference(unittest.TestCase):
    def test_parse_lldp_rem_rows_three_subindices(self):
        loc = [(".1.0.8802.1.1.2.1.3.7.1.4.12", '"ether12"')]
        chassis = [(".1.0.8802.1.1.2.1.4.1.1.5.100.12.1", '"18 FD 74 16 2D 06"')]
        port = [(".1.0.8802.1.1.2.1.4.1.1.7.100.12.1", '"SFP1"')]
        name = [(".1.0.8802.1.1.2.1.4.1.1.9.100.12.1", '"DATACENTER"')]
        rows = parse_lldp_rem_rows(loc, chassis, port, name)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["local_port"], "ether12")
        self.assertEqual(rows[0]["rem_chassis_mac"], "18:FD:74:16:2D:06")
        self.assertEqual(rows[0]["rem_sys_name"], "DATACENTER")

    def test_rooted_bfs_breaks_cycle_and_prefers_lldp(self):
        routers = [{"id": "router:r1", "ip": "192.168.0.1", "name": "R1", "macs": {"AA:AA:AA:AA:AA:01"}, "metrics": {}, "topo": {}}]
        switches = [
            {
                "id": "switch:s1",
                "ip": "192.168.1.1",
                "name": "S1",
                "macs": {"BB:BB:BB:BB:BB:01"},
                "metrics": {"ports": [{"if_index": 1, "display": "SFP1", "speed_mbps": 10000}]},
                "topo": {"fdb": [{"mac": "BB:BB:BB:BB:BB:02", "if_index": 1}]},
            },
            {
                "id": "switch:s2",
                "ip": "192.168.1.2",
                "name": "S2",
                "macs": {"BB:BB:BB:BB:BB:02"},
                "metrics": {"ports": [{"if_index": 1, "display": "SFP1", "speed_mbps": 10000}]},
                "topo": {"fdb": [{"mac": "BB:BB:BB:BB:BB:01", "if_index": 1}]},
            },
        ]
        lldp = {
            "router:r1": [{"local_port": "sfp-lan", "rem_chassis_mac": "BB:BB:BB:BB:BB:01", "rem_port_id": "SFP1", "rem_sys_name": "S1"}],
        }
        parents, depths = infer_multi_device_tree(routers, switches, lldp, {})
        self.assertEqual(depths["router:r1"], 0)
        self.assertEqual(depths["switch:s1"], 1)
        self.assertEqual(depths["switch:s2"], 2)
        self.assertEqual(parents["switch:s1"][0], "router:r1")
        self.assertEqual(parents["switch:s1"][3], "lldp")
        self.assertEqual(parents["switch:s2"][0], "switch:s1")


class TestDbHistoryParameterized(unittest.IsolatedAsyncioTestCase):
    async def test_get_history_custom_device_keys(self):
        with tempfile.TemporaryDirectory() as td:
            db = MetricsDB(os.path.join(td, "m.db"), retention_days=7)
            db.open()
            try:
                import time
                ts = int(time.time())
                await db.write_interface_samples([
                    (ts, "router", "wan1", "up", 1000.0, 12.5, 3.2),
                    (ts, "switch", "Port1", "up", 1000.0, 5.0, 1.0),
                    (ts, "sw2", "Port2", "up", 1000.0, 8.0, 2.0),
                ])
                h_default = await db.get_history(1, ["wan1"])
                self.assertIn("Port1", h_default["switch_ports"])
                self.assertNotIn("Port2", h_default["switch_ports"])
                h_sw2 = await db.get_history(1, ["wan1"], switch_device="sw2")
                self.assertIn("Port2", h_sw2["switch_ports"])
            finally:
                db.close()


class TestSnmpPortOverrides(unittest.TestCase):
    def test_parse_and_target_spec(self) -> None:
        from app.config import parse_snmp_port_overrides
        from app.snmp_client import SnmpClient

        ov = parse_snmp_port_overrides("192.168.1.253:1161, host.local:2161, [::1]:3161")
        self.assertEqual(dict(ov), {"192.168.1.253": 1161, "host.local": 2161, "::1": 3161})

        with self.assertRaises(ValueError):
            parse_snmp_port_overrides("192.168.1.253:99999")
        with self.assertRaises(ValueError):
            parse_snmp_port_overrides("192.168.1.253")

        class _StubSettings:
            switch_use_getbulk = True
            snmp_default_port = 161
            snmp_port_overrides = ov

            def snmp_port_for(self, host: str) -> int:
                key = host.strip().strip("[]").lower()
                return dict(self.snmp_port_overrides).get(key, self.snmp_default_port)

        client = SnmpClient(_StubSettings())  # type: ignore[arg-type]
        self.assertEqual(client._target_spec("192.168.1.1"), "192.168.1.1")
        self.assertEqual(client._target_spec("192.168.1.253"), "192.168.1.253:1161")
        self.assertEqual(client._target_spec("::1"), "[::1]:3161")


class TestIsPublicIp(unittest.TestCase):
    def test_is_public_ip(self) -> None:
        from app.poller import _is_public_ip

        # Use generic public resolver IPs (avoid real internal infrastructure IPs in repo)
        self.assertTrue(_is_public_ip("1.1.1.1"))
        self.assertTrue(_is_public_ip("8.8.8.8"))
        self.assertFalse(_is_public_ip("192.168.0.150"))
        self.assertFalse(_is_public_ip("198.51.100.10"))  # RFC 5737 TEST-NET is not global in stdlib
        self.assertFalse(_is_public_ip("10.0.0.1"))
        self.assertFalse(_is_public_ip("127.0.0.1"))
        self.assertFalse(_is_public_ip("169.254.1.1"))
        self.assertFalse(_is_public_ip("not-an-ip"))
        self.assertFalse(_is_public_ip(""))


if __name__ == "__main__":
    unittest.main()
