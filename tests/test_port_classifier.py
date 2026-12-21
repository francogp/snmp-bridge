import asyncio
import os
import tempfile
import unittest

from app.db import MetricsDB
from app.port_classifier import (
    OuiResolver,
    classify_multi_mac_port,
    is_laa_mac,
    parse_ieee_oui_text,
)


class PortClassifierTests(unittest.TestCase):
    def _mock_oui(self) -> OuiResolver:
        r = OuiResolver(enabled=False)
        r.set_table(
            {
                "005056": "VMware, Inc.",
                "000C29": "VMware, Inc.",
                "AC162D": "Hewlett Packard",
                "DC2C6E": "Routerboard.com",
                "D4BE5B": "Dell Inc.",
                "001B44": "SanDisk Corporation",
                "B827EB": "Raspberry Pi Foundation",
            }
        )
        return r

    def test_parse_ieee_oui_text(self) -> None:
        sample = """
        OUI/MA-L                                                    Organization
        company_id                                                  Organization
        00-50-56   (hex)\t\tVMware, Inc.
        005056     (base 16)\t\tVMware, Inc.
        DC2C6E     (base 16)\t\tRouterboard.com
        AC162D     (base 16)\t\tHewlett Packard
        """
        parsed = parse_ieee_oui_text(sample)
        self.assertEqual(parsed["005056"], "VMware, Inc.")
        self.assertEqual(parsed["DC2C6E"], "Routerboard.com")
        self.assertEqual(parsed["AC162D"], "Hewlett Packard")

    def test_is_laa_mac(self) -> None:
        self.assertTrue(is_laa_mac("52:54:00:12:34:56"))
        self.assertTrue(is_laa_mac("02:42:AC:11:00:02"))
        self.assertFalse(is_laa_mac("00:50:56:3F:16:00"))
        self.assertFalse(is_laa_mac("DC:2C:6E:70:EB:7B"))

    def test_virtual_host_by_oui(self) -> None:
        macs = [
            "00:50:56:3F:16:00",
            "00:50:56:3F:16:01",
            "AC:16:2D:8A:F3:64",
        ]
        cls = classify_multi_mac_port(macs, oui_resolver=self._mock_oui())
        self.assertEqual(cls.kind, "virtual_host")
        self.assertEqual(cls.confidence, "high")
        self.assertEqual(cls.short_label, "Hipervisor / VMs")
        self.assertEqual(cls.vendors.get("VMware, Inc."), 2)

    def test_virtual_host_by_laa_without_oui(self) -> None:
        macs = ["52:54:00:11:22:33", "52:54:00:44:55:66"]
        cls = classify_multi_mac_port(macs, oui_resolver=None)
        self.assertEqual(cls.kind, "virtual_host")
        self.assertEqual(cls.laa_count, 2)
        self.assertEqual(cls.confidence, "high")

    def test_multi_nic_same_device(self) -> None:
        macs = ["DC:2C:6E:70:EB:7B", "DC:2C:6E:70:EB:7D"]
        cls = classify_multi_mac_port(macs, oui_resolver=self._mock_oui())
        self.assertEqual(cls.kind, "multi_nic")
        self.assertEqual(cls.short_label, "Multi-interfaz")
        self.assertEqual(cls.cluster_count, 2)

    def test_unmanaged_hub_diverse_physical_vendors(self) -> None:
        macs = ["D4:BE:5B:11:22:33", "AC:16:2D:AA:BB:CC", "B8:27:EB:44:55:66"]
        cls = classify_multi_mac_port(macs, oui_resolver=self._mock_oui())
        self.assertEqual(cls.kind, "hub")
        self.assertEqual(cls.short_label, "No admin")
        self.assertEqual(cls.confidence, "medium")

    def test_lldp_station_only_classifies_virtual_host(self) -> None:
        macs = ["D4:BE:5B:11:22:33", "AC:16:2D:AA:BB:CC"]
        cls = classify_multi_mac_port(macs, oui_resolver=self._mock_oui(), lldp_cap_bits={7})
        self.assertEqual(cls.kind, "virtual_host")
        self.assertEqual(cls.confidence, "high")

    def test_manual_override_wins(self) -> None:
        macs = ["00:50:56:3F:16:00", "00:50:56:3F:16:01"]
        override = {
            "node_id": "hub:switch:192.168.0.2:if1",
            "display_name": "ESXi-01",
            "node_kind": "server",
            "notes": "Rack principal",
        }
        cls = classify_multi_mac_port(macs, oui_resolver=self._mock_oui(), override=override)
        self.assertEqual(cls.kind, "server")
        self.assertEqual(cls.confidence, "manual")
        self.assertTrue(cls.overridden)
        self.assertEqual(cls.notes, "Rack principal")

    def test_discovery_pending_returns_pending(self) -> None:
        macs = ["00:50:56:3F:16:00", "00:50:56:3F:16:01"]
        cls = classify_multi_mac_port(macs, oui_resolver=self._mock_oui(), discovery_pending=True)
        self.assertEqual(cls.kind, "pending")
        self.assertEqual(cls.short_label, "Escaneando…")

    def test_large_segment_with_incidental_vm_not_false_positive(self) -> None:
        # Only 1 virtual MAC out of 26, and no high-density cluster
        diverse_macs = [f"{i:02X}:00:11:22:33:44" for i in range(0, 50, 4)]  # U/L=0 (even multiples of 4)
        diverse_macs += [f"D4:BE:{i:02X}:AA:BB:CC" for i in range(12)]
        diverse_macs.append("00:50:56:3F:16:00")
        cls = classify_multi_mac_port(diverse_macs, oui_resolver=self._mock_oui())
        self.assertEqual(cls.kind, "hub")
        self.assertEqual(cls.confidence, "low")

    def test_db_overrides_and_oui_cache_roundtrip(self) -> None:
        async def _run() -> None:
            with tempfile.TemporaryDirectory() as tmp:
                db = MetricsDB(os.path.join(tmp, "test.db"), retention_days=7)
                db.open()
                try:
                    # Overrides CRUD
                    saved = await db.upsert_node_override(
                        "hub:switch:192.168.0.2:if5",
                        display_name="Proxmox-Cluster",
                        node_kind="virtual_host",
                        notes="Host de VMs",
                    )
                    self.assertEqual(saved["display_name"], "Proxmox-Cluster")
                    all_ov = await db.get_node_overrides()
                    self.assertIn("hub:switch:192.168.0.2:if5", all_ov)
                    self.assertTrue(await db.delete_node_override("hub:switch:192.168.0.2:if5"))
                    self.assertEqual(await db.get_node_overrides(), {})

                    # OUI cache replace & load
                    await db.replace_oui_cache({"005056": "VMware, Inc.", "DC2C6E": "Routerboard.com"}, 1700000000)
                    entries, ts = await db.get_oui_cache()
                    self.assertEqual(ts, 1700000000)
                    self.assertEqual(entries["005056"], "VMware, Inc.")
                finally:
                    db.close()

        asyncio.run(_run())


if __name__ == "__main__":
    unittest.main()
