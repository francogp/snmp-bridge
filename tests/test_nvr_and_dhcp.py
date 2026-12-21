import asyncio
import os
import tempfile
import unittest
import unittest.mock

from app.config import load_settings
from app.db import MetricsDB
from app.dhcp_client import parse_dhcp_leases
from app.nvr_client import (
    parse_channels,
    parse_device_info,
    parse_smart_status,
    parse_storage,
    parse_system_status,
)

NS = 'xmlns="http://www.hikvision.com/ver20/XMLSchema"'


class TestNvrParsers(unittest.TestCase):
    def test_device_info(self):
        xml = f"""<?xml version="1.0" encoding="UTF-8"?>
        <DeviceInfo {NS}>
          <deviceName>NVR Test</deviceName>
          <model>DS-7608NXI-K2/8P(D)</model>
          <firmwareVersion>V4.84.000</firmwareVersion>
        </DeviceInfo>"""
        res = parse_device_info(xml)
        self.assertEqual(res["device_name"], "NVR Test")
        self.assertEqual(res["model"], "DS-7608NXI-K2/8P(D)")
        self.assertEqual(res["firmware_version"], "V4.84.000")

    def test_smart_status(self):
        xml = f"""<SmartTestStatus {NS}>
          <id>1</id>
          <temprature>39</temprature>
          <powerOnDay>45</powerOnDay>
          <selfEvaluaingStatus>ok</selfEvaluaingStatus>
          <allEvaluaingStatus>functional</allEvaluaingStatus>
          <TestResultList>
            <TestResult><attributeID>5</attributeID><rawValue>0</rawValue></TestResult>
            <TestResult><attributeID>9</attributeID><rawValue>1082</rawValue></TestResult>
          </TestResultList>
        </SmartTestStatus>"""
        res = parse_smart_status(xml)
        self.assertEqual(res["temp_c"], 39)
        self.assertEqual(res["power_on_days"], 45)
        self.assertEqual(res["power_on_hours"], 1082)
        self.assertEqual(res["smart_status"], "ok")
        self.assertEqual(res["reallocated_sectors"], 0)

    def test_system_status_normal_and_zero(self):
        xml = f"""<DeviceStatus {NS}>
          <deviceUpTime>1612020</deviceUpTime>
          <Memory>
            <memoryUsage>630</memoryUsage>
            <memoryAvailable>269</memoryAvailable>
          </Memory>
        </DeviceStatus>"""
        res = parse_system_status(xml)
        self.assertEqual(res["uptime_sec"], 1612020)
        self.assertAlmostEqual(res["mem_used_pct"], 70.1, places=1)

        xml_zero = f"""<DeviceStatus {NS}>
          <deviceUpTime>10</deviceUpTime>
          <Memory><memoryUsage>0</memoryUsage><memoryAvailable>0</memoryAvailable></Memory>
        </DeviceStatus>"""
        self.assertIsNone(parse_system_status(xml_zero)["mem_used_pct"])

        xml_list = f"""<DeviceStatus {NS}>
          <deviceUpTime>1618004</deviceUpTime>
          <MemoryList>
            <Memory>
              <memoryDescription>DDR Memory</memoryDescription>
              <memoryUsage>602.851562</memoryUsage>
              <memoryAvailable>296.425781</memoryAvailable>
            </Memory>
          </MemoryList>
        </DeviceStatus>"""
        res_list = parse_system_status(xml_list)
        self.assertEqual(res_list["memory_used_mb"], 602)
        self.assertEqual(res_list["memory_avail_mb"], 296)
        self.assertAlmostEqual(res_list["mem_used_pct"], 67.0, places=1)

    def test_storage_states(self):
        xml_ok = f"""<storage {NS}><hddList><hdd>
          <id>1</id><status>ok</status><capacity>1907729</capacity><freeSpace>0</freeSpace><property>RW</property>
        </hdd></hddList></storage>"""
        self.assertEqual(parse_storage(xml_ok)["status"], "ok")

        xml_empty = f"""<storage {NS}><hddList></hddList></storage>"""
        self.assertEqual(parse_storage(xml_empty)["status"], "unknown")

        xml_bad = f"""<storage {NS}><hddList>
          <hdd><id>1</id><status>ok</status><capacity>100</capacity><freeSpace>50</freeSpace></hdd>
          <hdd><id>2</id><status>error</status><capacity>100</capacity><freeSpace>0</freeSpace></hdd>
        </hddList></storage>"""
        self.assertEqual(parse_storage(xml_bad)["status"], "degraded")

    def test_channels_join_absent_and_sort(self):
        ch_xml = f"""<InputProxyChannelList {NS}>
          <InputProxyChannel>
            <id>10</id><name>Cam10</name>
            <sourceInputPortDescriptor><ipAddress>192.168.254.10</ipAddress><proxyProtocol>HIKVISION</proxyProtocol><managePortNo>8000</managePortNo></sourceInputPortDescriptor>
          </InputProxyChannel>
          <InputProxyChannel>
            <id>2</id><name>Esquina</name>
            <sourceInputPortDescriptor><ipAddress>192.168.254.3</ipAddress><proxyProtocol>HIKVISION</proxyProtocol><managePortNo>8000</managePortNo></sourceInputPortDescriptor>
          </InputProxyChannel>
          <InputProxyChannel>
            <id>abc</id><name>Custom</name>
            <sourceInputPortDescriptor><ipAddress>192.168.254.99</ipAddress></sourceInputPortDescriptor>
          </InputProxyChannel>
        </InputProxyChannelList>"""
        st_xml = f"""<InputProxyChannelStatusList {NS}>
          <InputProxyChannelStatus><id>2</id><online>TRUE</online></InputProxyChannelStatus>
          <InputProxyChannelStatus><id>10</id><online>false</online></InputProxyChannelStatus>
        </InputProxyChannelStatusList>"""
        cams = parse_channels(ch_xml, st_xml)
        self.assertEqual([c["id"] for c in cams], ["2", "10", "abc"])
        self.assertTrue(cams[0]["online"])
        self.assertFalse(cams[1]["online"])
        self.assertFalse(cams[2]["online"])  # absent from status defaults to False


class TestDhcpParser(unittest.TestCase):
    def test_bound_priority_and_filters(self):
        raw = [
            {"address": "192.168.88.240", "mac-address": "70:1a:b8:79:2b:6f", "comment": "Celia PC wifi", "status": "waiting"},
            {"address": "192.168.88.240", "mac-address": "70:1A:B8:79:2B:6F", "host-name": "Celia-PC", "status": "bound"},
            {"address": "192.168.88.99", "mac-address": "AA:BB:CC:DD:EE:01", "host-name": "Bad", "status": "conflict"},
            {"address": "192.168.88.50", "mac-address": "AA:BB:CC:DD:EE:02", "host-name": "WaitNoComment", "status": "waiting"},
            {"address": "192.168.88.202", "mac-address": "9C:95:61:CC:48:A2", "comment": "TV sala PC", "status": "waiting"},
        ]
        res = parse_dhcp_leases(raw)
        self.assertIn("70:1A:B8:79:2B:6F", res)
        self.assertEqual(res["70:1A:B8:79:2B:6F"]["comment"], "Celia PC wifi")
        self.assertEqual(res["70:1A:B8:79:2B:6F"]["hostname"], "Celia-PC")
        self.assertEqual(res["70:1A:B8:79:2B:6F"]["status"], "bound")
        self.assertNotIn("AA:BB:CC:DD:EE:01", res)
        self.assertNotIn("AA:BB:CC:DD:EE:02", res)
        self.assertEqual(res["9C:95:61:CC:48:A2"]["comment"], "TV sala PC")


class TestCameraStateDB(unittest.TestCase):
    def test_monotonic_ever_online_and_no_cleanup(self):
        async def _run():
            with tempfile.TemporaryDirectory() as td:
                db = MetricsDB(os.path.join(td, "metrics.db"), retention_days=1)
                db.open()
                try:
                    h1 = await db.update_and_get_camera_history(
                        1000,
                        [
                            {"id": "1", "name": "Castelli", "online": True},
                            {"id": "7", "name": "Cam7", "online": False},
                        ],
                    )
                    self.assertTrue(h1["1"]["ever_online"])
                    self.assertEqual(h1["1"]["last_online_ts"], 1000)
                    self.assertFalse(h1["7"]["ever_online"])

                    # Camera 1 drops; ever_online & last_online_ts must stick
                    h2 = await db.update_and_get_camera_history(
                        2000,
                        [
                            {"id": "1", "name": "Castelli Renamed", "online": False},
                            {"id": "7", "name": "Cam7", "online": False},
                        ],
                    )
                    self.assertTrue(h2["1"]["ever_online"])
                    self.assertEqual(h2["1"]["last_online_ts"], 1000)
                    self.assertEqual(h2["1"]["name"], "Castelli Renamed")
                    self.assertFalse(h2["7"]["ever_online"])

                    # Empty list is a no-op
                    self.assertEqual(await db.update_and_get_camera_history(3000, []), {})

                    # Cleanup must NOT delete nvr_camera_state rows
                    await db.cleanup_old()
                    h3 = await db.update_and_get_camera_history(
                        3000, [{"id": "1", "name": "Castelli Renamed", "online": False}]
                    )
                    self.assertTrue(h3["1"]["ever_online"])

                    # Generic device_samples & switch_ports history
                    import time
                    now = int(time.time())
                    await db.write_device_sample(now, "minisforum", 4.2, 46.5, 3600)
                    await db.write_interface_samples([(now, "switch", "Port2", "up", 1000.0, 1.5, 0.2)])
                    hist = await db.get_history(24, [])
                    self.assertIn("minisforum", hist["devices"])
                    self.assertEqual(hist["devices"]["minisforum"][-1]["mem_used_pct_avg"], 46.5)
                    self.assertIn("Port2", hist["switch_ports"])

                    # Persistent UI prefs in meta table
                    self.assertEqual(await db.get_meta("ui_expand_all_hosts", "0"), "0")
                    await db.set_meta("ui_expand_all_hosts", "1")
                    self.assertEqual(await db.get_meta("ui_expand_all_hosts", "0"), "1")
                finally:
                    db.close()

        asyncio.run(_run())


class TestConfigDefaults(unittest.TestCase):
    def _base_env(self) -> dict[str, str]:
        return {
            "BRIDGE_API_KEY": "a" * 32,
            "ROUTER_ENABLED": "false",
            "SWITCH_ENABLED": "false",
            "NVR_ENABLED": "false",
            "ROUTER_REST_ENABLED": "false",
        }

    def test_allowed_cidrs_derived_from_lan_cidr_and_tplink_opt_in(self):
        env = self._base_env()
        env["LAN_CIDR"] = "10.20.30.0/24"
        with unittest.mock.patch.dict(os.environ, env, clear=True):
            s = load_settings()
        self.assertEqual(
            [str(c) for c in s.allowed_cidrs],
            ["10.20.30.0/24", "127.0.0.1/32"],
        )
        self.assertFalse(s.tplink_enabled)
        self.assertEqual(s.tplink_host, "")

    def test_tplink_enabled_requires_host_and_password(self):
        env = self._base_env()
        env["TPLINK_ENABLED"] = "true"
        env["TPLINK_PASSWORD"] = "secret"
        with unittest.mock.patch.dict(os.environ, env, clear=True):
            with self.assertRaises(RuntimeError):
                load_settings()


if __name__ == "__main__":
    unittest.main()
