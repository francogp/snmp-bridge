import ipaddress
import sys
import types
import unittest
from dataclasses import dataclass
from unittest.mock import patch

from app.config import Settings
from app.tplink_client import TplinkClient, _merge_client_record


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
        router_name="Router",
        router_host="192.168.88.1",
        router_snmp_user="u",
        router_snmp_auth_proto="SHA",
        router_snmp_auth_pass="p",
        router_snmp_priv_proto="AES",
        router_snmp_priv_pass="p",
        switch_enabled=True,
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


@dataclass
class _Dev:
    hostname: str
    ipaddr: str
    macaddr: str
    type: str
    signal: int | None = None
    tx_rate: int | None = None
    rx_rate: int | None = None


@dataclass
class _Status:
    devices: list


@dataclass
class _Node:
    name: str
    model: str
    role: str
    ipaddr: str
    macaddr: str
    location: str = ""
    connect_type: str = ""
    client_num: int = 0
    signal_level: int = 0


@dataclass
class _MeshClientEntry:
    hostname: str
    ipaddr: str
    macaddr: str
    is_wired: bool = False
    signal: int | None = None


@dataclass
class _MeshAP:
    name: str
    macaddr: str
    clients: list
    _macaddr_24g: str = ""
    _macaddr_5g: str = ""
    link_speed_24g: int | None = None
    signal_strength_24g: int | None = None
    signal_level_24g: int | None = None
    link_speed_5g: int | None = None
    signal_strength_5g: int | None = None
    signal_level_5g: int | None = None


class _FakeClient:
    def __init__(self, status=None, nodes=None, mesh_clients=None, fail_auth=False):
        self._status = status or _Status([])
        self._nodes = nodes or []
        self._mesh_clients = mesh_clients or []
        self._fail_auth = fail_auth
        self.timeout = None
        self.logged_out = False
        self.authorized = False

    def authorize(self):
        if self._fail_auth:
            raise RuntimeError("auth failed")
        self.authorized = True

    def get_status(self):
        return self._status

    def get_mesh_nodes(self):
        return self._nodes

    def get_mesh_clients(self):
        return self._mesh_clients

    def logout(self):
        self.logged_out = True


class TestTplinkClientSatellites(unittest.TestCase):
    def _run_with_clients(self, mapping, force=False, client_obj=None):
        fake_mod = types.ModuleType("tplinkrouterc6u")
        calls = []

        class _Provider:
            @staticmethod
            def get_client(url, _pw):
                calls.append(url)
                return mapping[url]

        fake_mod.TplinkRouterProvider = _Provider
        c = client_obj or TplinkClient(_make_settings())
        with patch.dict(sys.modules, {"tplinkrouterc6u": fake_mod}):
            res = c._collect_sync(force=force)
        return res, calls, c

    def test_discovers_and_merges_satellite_clients(self):
        ctrl = _FakeClient(
            status=_Status([
                _Dev("NOTEBOOK-CELIA", "192.168.88.253", "8C-55-4A-4F-47-14", "HOST_2G", -46, 573000, 516000),
                _Dev("network_device", "0.0.0.0", "02-00-00-00-00-01", "WIRED"),
            ]),
            nodes=[
                _Node("Archer BE400", "BE400", "main_router", "192.168.88.32", "68-7F-F0-6B-3E-0C"),
                _Node("Archer BE230", "BE230", "satellite_router", "192.168.88.24", "68-7F-F0-21-8F-FC"),
                _Node("External", "X", "satellite_router", "10.0.0.99", "AA-BB-CC-DD-EE-FF"),
            ],
            mesh_clients=[
                _MeshAP("Archer BE400", "68-7F-F0-6B-3E-0C", []),
                _MeshAP(
                    "Archer BE230",
                    "68-7F-F0-21-8F-FC",
                    [
                        _MeshClientEntry("NOTEBOOK-CELIA", "192.168.88.253", "8C-55-4A-4F-47-14", False, -46),
                        _MeshClientEntry("network_device", "0.0.0.0", "02-00-00-00-00-01", True, 0),
                    ],
                    _macaddr_5g="68-7F-F0-21-8F-FE",
                ),
            ],
        )
        sat = _FakeClient(
            status=_Status([
                _Dev("NOTEBOOK-CELIA", "192.168.88.253", "8C-55-4A-4F-47-14", "HOST_2G", -47, 573500, 573500),
                _Dev("NOTEBOOK-FRANCO", "192.168.88.252", "2C-9C-58-22-D0-7D", "HOST_5G", -62, 816600, 864700),
                _Dev("POCO-F8-Ultra", "192.168.88.245", "08-B3-39-19-27-89", "HOST_5G", -57, 1200900, 960700),
                _Dev("ghost", "0.0.0.0", "68-7F-F0-21-8F-FE", "UNKNOWN"),
            ])
        )
        res, calls, _ = self._run_with_clients({
            "http://192.168.88.32": ctrl,
            "http://192.168.88.24": sat,
        })
        self.assertEqual(calls, ["http://192.168.88.32", "http://192.168.88.24"])
        self.assertTrue(ctrl.logged_out)
        self.assertTrue(sat.logged_out)
        self.assertEqual(sat.timeout, 5)
        by_ip = {c["ip"]: c for c in res["clients"]}
        self.assertIn("192.168.88.252", by_ip)
        self.assertIn("192.168.88.245", by_ip)
        self.assertEqual(by_ip["192.168.88.252"]["ap_name"], "Archer BE230")
        self.assertEqual(by_ip["192.168.88.252"]["band"], "5G")
        self.assertEqual(by_ip["192.168.88.252"]["rssi"], -62)
        self.assertEqual(by_ip["192.168.88.245"]["ap_name"], "Archer BE230")

    def test_satellite_failure_backs_off_and_force_clears_it(self):
        ctrl = _FakeClient(
            status=_Status([
                _Dev("Redmi", "192.168.88.22", "DE-B3-58-73-B7-CE", "HOST_5G", -55, 480000, 480000),
            ]),
            nodes=[
                _Node("Archer BE400", "BE400", "main_router", "192.168.88.32", "68-7F-F0-6B-3E-0C"),
                _Node("Archer BE230", "BE230", "satellite_router", "192.168.88.24", "68-7F-F0-21-8F-FC"),
            ],
            mesh_clients=[],
        )
        failing_sat = _FakeClient(fail_auth=True)
        mapping = {"http://192.168.88.32": ctrl, "http://192.168.88.24": failing_sat}

        res1, calls1, client_obj = self._run_with_clients(mapping)
        self.assertEqual(len(res1["clients"]), 1)
        self.assertEqual(calls1, ["http://192.168.88.32", "http://192.168.88.24"])
        self.assertIn("192.168.88.24", client_obj._satellite_backoff)

        # Second call skips backed-off satellite
        _, calls2, _ = self._run_with_clients(mapping, force=False, client_obj=client_obj)
        self.assertEqual(calls2, ["http://192.168.88.32"])

        # Force call clears backoff and retries satellite
        _, calls3, _ = self._run_with_clients(mapping, force=True, client_obj=client_obj)
        self.assertEqual(calls3, ["http://192.168.88.32", "http://192.168.88.24"])

    def test_merge_preserves_ip_and_non_null_fields(self):
        existing = {
            "mac": "AA:BB:CC:DD:EE:FF",
            "ip": "192.168.88.50",
            "hostname": "Phone",
            "ap_name": "Archer BE400",
            "band": "5G",
            "rssi": -55,
            "tx_rate_mbps": 866.0,
            "rx_rate_mbps": 866.0,
            "is_wired": False,
        }
        incoming_no_ip = {"mac": "AA:BB:CC:DD:EE:FF", "ip": None, "hostname": None, "band": "unknown", "rssi": None}
        self.assertEqual(_merge_client_record(existing, incoming_no_ip), existing)

        incoming_partial = {
            "mac": "AA:BB:CC:DD:EE:FF",
            "ip": "192.168.88.50",
            "hostname": None,
            "ap_name": "Archer BE230",
            "band": "5G",
            "rssi": -60,
            "tx_rate_mbps": None,
            "rx_rate_mbps": None,
        }
        merged = _merge_client_record(existing, incoming_partial)
        self.assertEqual(merged["hostname"], "Phone")
        self.assertEqual(merged["tx_rate_mbps"], 866.0)
        self.assertEqual(merged["rssi"], -60)


if __name__ == "__main__":
    unittest.main()
