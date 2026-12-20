import asyncio
import ipaddress
import unittest
from unittest.mock import patch

from app.config import Settings
from app.poller import BridgeState
from app.win_exporter_client import (
    compute_cpu_delta_pct,
    parse_hardware_exporter_metrics,
    parse_windows_exporter_metrics,
)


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
        tplink_enabled=False,
        tplink_host="",
        tplink_password="",
        tplink_timeout=10,
        tplink_backoff=120,
        tplink_stale_ttl=300,
        nvr_enabled=False,
        nvr_host="192.168.88.34",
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
        win_exporter_enabled=True,
        win_exporter_port=9182,
        hw_exporter_port=9888,
    )
    defaults.update(overrides)
    return Settings(**defaults)


SAMPLE_WIN_EXP = """# TYPE windows_cpu_time_seconds_total counter
windows_cpu_time_seconds_total{core="0,0",mode="idle"} 800
windows_cpu_time_seconds_total{core="0,0",mode="user"} 150
windows_cpu_time_seconds_total{core="0,0",mode="privileged"} 50
windows_memory_available_bytes 8.0e+09
windows_memory_physical_total_bytes 1.6e+10
windows_system_boot_time_timestamp 1000
windows_os_info{build_number="26300",product="Windows 11 Pro",version="10.0.26300"} 1
windows_thermalzone_high_precision_temperature{object_instance="\\_TZ.THRM"} 3432
windows_thermalzone_temperature_kelvin{object_instance="\\_TZ.THRM"} 343
windows_thermalzone_temperature_kelvin{object_instance="\\_TZ.BOGUS"} 0
windows_logical_disk_size_bytes{volume="C:"} 107374182400
windows_logical_disk_free_bytes{volume="C:"} 53687091200
windows_logical_disk_size_bytes{volume="HarddiskVolume2"} 205520896
windows_logical_disk_free_bytes{volume="HarddiskVolume2"} 135266304
windows_logical_disk_size_bytes{volume="E:"} 0
windows_logical_disk_free_bytes{volume="E:"} 0
windows_logical_disk_size_bytes{volume="F:"} 1000000
"""

SAMPLE_HW_EXP = """# TYPE hardware_cpu_temperature_cpu_package gauge
hardware_cpu_temperature_cpu_package{name="Intel Core i5-10300H"} 81
hardware_cpu_temperature_cpu_core_distance_to_tjmax{name="Intel Core i5-10300H", core="1"} 19
hardware_gpu_temperature_gpu_core{name="NVIDIA GeForce GTX 1650 Ti", vendor="nvidia"} 53
hardware_storage_smart_temperature_celsius{device="/dev/sda", protocol="nvme"} 53
hardware_storage_temperature_warning_temperature{name="WDC"} 79
hardware_storage_temperature_critical_temperature{name="WDC"} 84
hardware_motherboard_temperature_bogus{name="X"} 127
hardware_motherboard_fan_chassis{name="Fan1"} 1850
hardware_motherboard_fan_control{name="Fan1"} 45
"""


class TestWinExporterClient(unittest.TestCase):
    def test_parse_windows_exporter_and_cpu_delta(self):
        p = parse_windows_exporter_metrics(SAMPLE_WIN_EXP, now_ts=1360)
        self.assertEqual(p["idle_sec"], 800.0)
        self.assertEqual(p["total_sec"], 1000.0)
        self.assertEqual(p["mem_used_pct"], 50.0)
        self.assertEqual(p["uptime_sec"], 360)
        self.assertEqual(p["sys_descr"], "Windows 11 Pro (10.0.26300)")
        self.assertEqual(p["temp_c"], 70.1)
        self.assertEqual(p["storage_used_pct"], 50.0)
        self.assertEqual(p["storage"], [{"name": "C:", "total_gb": 100.0, "free_gb": 50.0, "used_pct": 50.0}])

        self.assertIsNone(compute_cpu_delta_pct(None, 800.0, 1000.0))
        self.assertEqual(compute_cpu_delta_pct((800.0, 1000.0), 875.0, 1100.0), 25.0)
        self.assertIsNone(compute_cpu_delta_pct((800.0, 1000.0), 10.0, 20.0))  # reboot reset

    def test_parse_hardware_exporter_filters_bogus_and_prefers_cpu_pkg(self):
        hw = parse_hardware_exporter_metrics(SAMPLE_HW_EXP)
        self.assertEqual(hw["temp_c"], 81.0)
        self.assertEqual(hw["hdd_temp_c"], 53.0)
        self.assertEqual(hw["fan_rpm"], 1850)

    def test_poller_partial_port_backoff_and_arp_promotion(self):
        state = BridgeState(_make_settings(), None, None, None)
        state.router_topo = {
            "router_macs": [],
            "arp": [
                {"mac": "8C:55:4A:4F:47:14", "ip": "192.168.88.253"},
                {"mac": "AA:BB:CC:DD:EE:FF", "ip": "10.0.0.99"},  # outside lan_cidr
            ],
            "default_wan_if_indices": [],
        }

        calls = []

        async def _fake_probe(ip, port):
            calls.append((ip, port))
            if ip == "192.168.88.253" and port == 9182:
                return SAMPLE_WIN_EXP
            return None

        with patch("app.poller.probe_windows_endpoint", side_effect=_fake_probe):
            asyncio.run(state._collect_win_once())

        # Only in-LAN host probed; external 10.0.0.99 skipped
        self.assertEqual(sorted(calls), [("192.168.88.253", 9182), ("192.168.88.253", 9888)])
        # Only failed port (9888) enters backoff — active port (9182) does NOT
        self.assertNotIn(("192.168.88.253", 9182), state._win_backoff)
        self.assertIn(("192.168.88.253", 9888), state._win_backoff)

        arp_node = next(n for n in state.topology["nodes"] if n["ip"] == "192.168.88.253")
        self.assertEqual(arp_node["status"], "up")
        self.assertEqual(arp_node["source"], "arp_fallback+win_exp")
        self.assertEqual(arp_node["mem_used_pct"], 50.0)

        # Next poll: host goes offline (9182 fails). Cached win_exp stats MUST be cleared immediately.
        async def _fake_probe_down(ip, port):
            return None

        with patch("app.poller.probe_windows_endpoint", side_effect=_fake_probe_down):
            asyncio.run(state._collect_win_once())

        arp_node_after = next(n for n in state.topology["nodes"] if n["ip"] == "192.168.88.253")
        self.assertEqual(arp_node_after["status"], "arp")
        self.assertEqual(arp_node_after["source"], "arp_fallback")
        self.assertNotIn("mem_used_pct", arp_node_after)


if __name__ == "__main__":
    unittest.main()
