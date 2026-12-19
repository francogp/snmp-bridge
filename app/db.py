from __future__ import annotations

import asyncio
import os
import sqlite3
import time
from typing import Any


class MetricsDB:
    def __init__(self, db_path: str, retention_days: int) -> None:
        self.db_path = db_path
        self.retention_days = retention_days
        self._lock = asyncio.Lock()
        self._conn: sqlite3.Connection | None = None

    def open(self) -> None:
        os.makedirs(os.path.dirname(self.db_path) or ".", exist_ok=True)
        conn = sqlite3.connect(self.db_path, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA busy_timeout=5000;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS router_samples (
              ts INTEGER PRIMARY KEY,
              cpu_pct REAL,
              mem_used_pct REAL,
              uptime_sec INTEGER
            );
            CREATE TABLE IF NOT EXISTS interface_samples (
              ts INTEGER NOT NULL,
              device TEXT NOT NULL,
              if_name TEXT NOT NULL,
              status TEXT NOT NULL,
              speed_mbps REAL,
              rx_mbps REAL,
              tx_mbps REAL,
              PRIMARY KEY (device, if_name, ts)
            );
            CREATE INDEX IF NOT EXISTS idx_if_ts ON interface_samples(ts);
            CREATE TABLE IF NOT EXISTS nvr_camera_state (
              camera_id TEXT PRIMARY KEY,
              name TEXT,
              ever_online INTEGER NOT NULL DEFAULT 0,
              last_online_ts INTEGER
            );
            CREATE TABLE IF NOT EXISTS device_samples (
              ts INTEGER NOT NULL,
              device TEXT NOT NULL,
              cpu_pct REAL,
              mem_used_pct REAL,
              uptime_sec INTEGER,
              PRIMARY KEY (device, ts)
            );
            CREATE INDEX IF NOT EXISTS idx_dev_ts ON device_samples(ts);
            """
        )
        conn.commit()
        self._conn = conn

    def close(self) -> None:
        if self._conn is not None:
            self._conn.close()
            self._conn = None

    def ping(self) -> bool:
        try:
            if self._conn is None:
                return False
            self._conn.execute("SELECT 1").fetchone()
            return True
        except Exception:
            return False

    async def write_router_sample(
        self, ts: int, cpu_pct: float | None, mem_used_pct: float | None, uptime_sec: int | None
    ) -> None:
        async with self._lock:
            await asyncio.to_thread(self._write_router_sync, ts, cpu_pct, mem_used_pct, uptime_sec)

    def _write_router_sync(
        self, ts: int, cpu_pct: float | None, mem_used_pct: float | None, uptime_sec: int | None
    ) -> None:
        assert self._conn is not None
        self._conn.execute(
            "INSERT OR REPLACE INTO router_samples (ts, cpu_pct, mem_used_pct, uptime_sec) VALUES (?, ?, ?, ?)",
            (ts, cpu_pct, mem_used_pct, uptime_sec),
        )
        self._conn.commit()

    async def write_interface_samples(self, rows: list[tuple[int, str, str, str, float | None, float | None, float | None]]) -> None:
        if not rows:
            return
        async with self._lock:
            await asyncio.to_thread(self._write_interfaces_sync, rows)

    def _write_interfaces_sync(self, rows: list[tuple[int, str, str, str, float | None, float | None, float | None]]) -> None:
        assert self._conn is not None
        self._conn.executemany(
            """
            INSERT OR REPLACE INTO interface_samples
              (ts, device, if_name, status, speed_mbps, rx_mbps, tx_mbps)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            rows,
        )
        self._conn.commit()

    async def write_device_sample(
        self, ts: int, device: str, cpu_pct: float | None, mem_used_pct: float | None, uptime_sec: int | None
    ) -> None:
        async with self._lock:
            await asyncio.to_thread(self._write_device_sync, ts, device, cpu_pct, mem_used_pct, uptime_sec)

    def _write_device_sync(
        self, ts: int, device: str, cpu_pct: float | None, mem_used_pct: float | None, uptime_sec: int | None
    ) -> None:
        assert self._conn is not None
        self._conn.execute(
            "INSERT OR REPLACE INTO device_samples (ts, device, cpu_pct, mem_used_pct, uptime_sec) VALUES (?, ?, ?, ?, ?)",
            (ts, device, cpu_pct, mem_used_pct, uptime_sec),
        )
        self._conn.commit()

    async def cleanup_old(self) -> int:
        cutoff = int(time.time()) - self.retention_days * 86400
        async with self._lock:
            return await asyncio.to_thread(self._cleanup_sync, cutoff)

    def _cleanup_sync(self, cutoff: int) -> int:
        assert self._conn is not None
        c1 = self._conn.execute("DELETE FROM router_samples WHERE ts < ?", (cutoff,)).rowcount
        c2 = self._conn.execute("DELETE FROM interface_samples WHERE ts < ?", (cutoff,)).rowcount
        c3 = self._conn.execute("DELETE FROM device_samples WHERE ts < ?", (cutoff,)).rowcount
        self._conn.commit()
        return (c1 or 0) + (c2 or 0) + (c3 or 0)

    async def update_and_get_camera_history(
        self, ts: int, cameras: list[dict[str, Any]]
    ) -> dict[str, dict[str, Any]]:
        if not cameras:
            return {}
        async with self._lock:
            return await asyncio.to_thread(self._update_camera_history_sync, ts, cameras)

    def _update_camera_history_sync(
        self, ts: int, cameras: list[dict[str, Any]]
    ) -> dict[str, dict[str, Any]]:
        assert self._conn is not None
        rows = [
            (
                str(c["id"]),
                c.get("name"),
                1 if c.get("online") else 0,
                ts if c.get("online") else None,
            )
            for c in cameras
        ]
        self._conn.executemany(
            """
            INSERT INTO nvr_camera_state (camera_id, name, ever_online, last_online_ts)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(camera_id) DO UPDATE SET
              name = excluded.name,
              ever_online = MAX(nvr_camera_state.ever_online, excluded.ever_online),
              last_online_ts = COALESCE(excluded.last_online_ts, nvr_camera_state.last_online_ts)
            """,
            rows,
        )
        self._conn.commit()
        fetched = self._conn.execute(
            "SELECT camera_id, name, ever_online, last_online_ts FROM nvr_camera_state"
        ).fetchall()
        return {
            str(r["camera_id"]): {
                "name": r["name"],
                "ever_online": bool(r["ever_online"]),
                "last_online_ts": r["last_online_ts"],
            }
            for r in fetched
        }

    async def get_history(self, hours: int, wan_ifaces: list[str]) -> dict[str, Any]:
        return await asyncio.to_thread(self._get_history_sync, hours, wan_ifaces)

    def _get_history_sync(self, hours: int, wan_ifaces: list[str]) -> dict[str, Any]:
        assert self._conn is not None
        bucket = 300
        since = int(time.time()) - hours * 3600

        router_rows = self._conn.execute(
            """
            SELECT (ts / ?) * ? AS bts,
                   ROUND(AVG(cpu_pct), 2) AS cpu_pct_avg,
                   ROUND(MAX(cpu_pct), 2) AS cpu_pct_max,
                   ROUND(AVG(mem_used_pct), 2) AS mem_used_pct_avg
            FROM router_samples
            WHERE ts >= ?
            GROUP BY bts
            ORDER BY bts ASC
            """,
            (bucket, bucket, since),
        ).fetchall()

        wans: dict[str, list[dict[str, Any]]] = {}
        for if_name in wan_ifaces:
            rows = self._conn.execute(
                """
                SELECT (ts / ?) * ? AS bts,
                       ROUND(AVG(rx_mbps), 2) AS rx_mbps_avg,
                       ROUND(AVG(tx_mbps), 2) AS tx_mbps_avg,
                       ROUND(MAX(rx_mbps), 2) AS rx_mbps_max,
                       ROUND(MAX(tx_mbps), 2) AS tx_mbps_max
                FROM interface_samples
                WHERE device = 'router' AND if_name = ? AND ts >= ?
                GROUP BY bts
                ORDER BY bts ASC
                """,
                (bucket, bucket, if_name, since),
            ).fetchall()
            wans[if_name] = [
                {
                    "ts": int(r["bts"]),
                    "rx_mbps_avg": r["rx_mbps_avg"],
                    "tx_mbps_avg": r["tx_mbps_avg"],
                    "rx_mbps_max": r["rx_mbps_max"],
                    "tx_mbps_max": r["tx_mbps_max"],
                }
                for r in rows
            ]

        dev_rows = self._conn.execute(
            """
            SELECT device,
                   (ts / ?) * ? AS bts,
                   ROUND(AVG(cpu_pct), 2) AS cpu_pct_avg,
                   ROUND(MAX(cpu_pct), 2) AS cpu_pct_max,
                   ROUND(AVG(mem_used_pct), 2) AS mem_used_pct_avg
            FROM device_samples
            WHERE ts >= ?
            GROUP BY device, bts
            ORDER BY device ASC, bts ASC
            """,
            (bucket, bucket, since),
        ).fetchall()
        devices: dict[str, list[dict[str, Any]]] = {}
        for r in dev_rows:
            devices.setdefault(r["device"], []).append(
                {
                    "ts": int(r["bts"]),
                    "cpu_pct_avg": r["cpu_pct_avg"],
                    "cpu_pct_max": r["cpu_pct_max"],
                    "mem_used_pct_avg": r["mem_used_pct_avg"],
                }
            )

        sw_rows = self._conn.execute(
            """
            SELECT if_name,
                   (ts / ?) * ? AS bts,
                   ROUND(AVG(rx_mbps), 2) AS rx_mbps_avg,
                   ROUND(AVG(tx_mbps), 2) AS tx_mbps_avg
            FROM interface_samples
            WHERE device = 'switch' AND ts >= ?
            GROUP BY if_name, bts
            ORDER BY if_name ASC, bts ASC
            """,
            (bucket, bucket, since),
        ).fetchall()
        switch_ports: dict[str, list[dict[str, Any]]] = {}
        for r in sw_rows:
            switch_ports.setdefault(r["if_name"], []).append(
                {
                    "ts": int(r["bts"]),
                    "rx_mbps_avg": r["rx_mbps_avg"],
                    "tx_mbps_avg": r["tx_mbps_avg"],
                }
            )

        return {
            "bucket_seconds": bucket,
            "hours": hours,
            "router": [
                {
                    "ts": int(r["bts"]),
                    "cpu_pct_avg": r["cpu_pct_avg"],
                    "cpu_pct_max": r["cpu_pct_max"],
                    "mem_used_pct_avg": r["mem_used_pct_avg"],
                }
                for r in router_rows
            ],
            "wans": wans,
            "devices": devices,
            "switch_ports": switch_ports,
        }
