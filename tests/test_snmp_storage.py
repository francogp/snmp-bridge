import unittest

from app.snmp_client import (
    OID_HR_STORAGE_FIXED_DISK,
    OID_HR_STORAGE_RAM,
    _parse_hr_storage,
    _parse_size_kb,
)
from app.tplink_client import _normalize_pct


class TestSnmpStorageAndTplinkHelpers(unittest.TestCase):
    def test_parse_hr_storage_linux_and_overflow_guard(self):
        st_type = [
            (".1.3.6.1.2.1.25.2.3.1.2.1", OID_HR_STORAGE_RAM),
            (".1.3.6.1.2.1.25.2.3.1.2.11", OID_HR_STORAGE_RAM),
            (".1.3.6.1.2.1.25.2.3.1.2.32", OID_HR_STORAGE_FIXED_DISK),
            (".1.3.6.1.2.1.25.2.3.1.2.33", OID_HR_STORAGE_FIXED_DISK),  # /run skipped
            (".1.3.6.1.2.1.25.2.3.1.2.34", OID_HR_STORAGE_FIXED_DISK),  # negative overflow skipped
            (".1.3.6.1.2.1.25.2.3.1.2.35", OID_HR_STORAGE_FIXED_DISK),  # docker overlay skipped
        ]
        st_descr = [
            (".1.3.6.1.2.1.25.2.3.1.3.1", '"Physical memory"'),
            (".1.3.6.1.2.1.25.2.3.1.3.11", '"Available memory"'),
            (".1.3.6.1.2.1.25.2.3.1.3.32", '"/"'),
            (".1.3.6.1.2.1.25.2.3.1.3.33", '"/run"'),
            (".1.3.6.1.2.1.25.2.3.1.3.34", '"/overflow"'),
            (".1.3.6.1.2.1.25.2.3.1.3.35", '"/var/lib/docker/rootfs/overlayfs/abc"'),
        ]
        st_units = [
            (".1.3.6.1.2.1.25.2.3.1.4.1", "1024"),
            (".1.3.6.1.2.1.25.2.3.1.4.11", "1024"),
            (".1.3.6.1.2.1.25.2.3.1.4.32", "4096"),
            (".1.3.6.1.2.1.25.2.3.1.4.33", "4096"),
            (".1.3.6.1.2.1.25.2.3.1.4.34", "4096"),
            (".1.3.6.1.2.1.25.2.3.1.4.35", "4096"),
        ]
        st_size = [
            (".1.3.6.1.2.1.25.2.3.1.5.1", "1000"),
            (".1.3.6.1.2.1.25.2.3.1.5.11", "600"),
            (".1.3.6.1.2.1.25.2.3.1.5.32", "26214400"),  # 100 GiB
            (".1.3.6.1.2.1.25.2.3.1.5.33", "1000"),
            (".1.3.6.1.2.1.25.2.3.1.5.34", "-12345"),
            (".1.3.6.1.2.1.25.2.3.1.5.35", "26214400"),
        ]
        st_used = [
            (".1.3.6.1.2.1.25.2.3.1.6.1", "900"),
            (".1.3.6.1.2.1.25.2.3.1.6.11", "0"),
            (".1.3.6.1.2.1.25.2.3.1.6.32", "13107200"),  # 50 GiB
            (".1.3.6.1.2.1.25.2.3.1.6.33", "10"),
            (".1.3.6.1.2.1.25.2.3.1.6.34", "10"),
            (".1.3.6.1.2.1.25.2.3.1.6.35", "13107200"),
        ]
        mem, storage, used_pct = _parse_hr_storage(
            st_type, st_descr, st_units, st_size, st_used, linux_mem=True
        )
        self.assertEqual(mem, 40.0)
        self.assertEqual(used_pct, 50.0)
        self.assertEqual(storage, [{"name": "/", "total_gb": 100.0, "free_gb": 50.0, "used_pct": 50.0}])

    def test_parse_size_kb(self):
        self.assertEqual(_parse_size_kb("17207475972"), 17207475972.0)
        self.assertEqual(_parse_size_kb('"16.0 TB"'), 16.0 * (1024.0**3))
        self.assertIsNone(_parse_size_kb("No Such Instance"))

    def test_normalize_pct(self):
        self.assertEqual(_normalize_pct(0.16), 16.0)
        self.assertEqual(_normalize_pct(51), 51.0)
        self.assertIsNone(_normalize_pct(None))
        self.assertIsNone(_normalize_pct(-1))
        self.assertIsNone(_normalize_pct(150))


if __name__ == "__main__":
    unittest.main()
