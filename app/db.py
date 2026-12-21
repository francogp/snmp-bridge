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
            CREATE TABLE IF NOT EXISTS node_overrides (
              node_id TEXT PRIMARY KEY,
              display_name TEXT,
              node_kind TEXT,
              notes TEXT,
              updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS oui_cache (
              prefix TEXT PRIMARY KEY,
              vendor TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS meta (
              key TEXT PRIMARY KEY,
              value TEXT NOT NULL
            );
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

    async def get_history(
        self,
        hours: int,
        wan_ifaces: list[str],
        router_device: str = "router",
        switch_device: str = "switch",
    ) -> dict[str, Any]:
        return await asyncio.to_thread(self._get_history_sync, hours, wan_ifaces, router_device, switch_device)

    def _get_history_sync(
        self,
        hours: int,
        wan_ifaces: list[str],
        router_device: str = "router",
        switch_device: str = "switch",
    ) -> dict[str, Any]:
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
                WHERE device = ? AND if_name = ? AND ts >= ?
                GROUP BY bts
                ORDER BY bts ASC
                """,
                (bucket, bucket, router_device, if_name, since),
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
            WHERE device = ? AND ts >= ?
            GROUP BY if_name, bts
            ORDER BY if_name ASC, bts ASC
            """,
            (bucket, bucket, switch_device, since),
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

    # --- Node overrides (prepared for future UI annotations) ---

    async def get_node_overrides(self) -> dict[str, dict[str, Any]]:
        async with self._lock:
            return await asyncio.to_thread(self._get_node_overrides_sync)

    def _get_node_overrides_sync(self) -> dict[str, dict[str, Any]]:
        assert self._conn is not None
        rows = self._conn.execute(
            "SELECT node_id, display_name, node_kind, notes, updated_at FROM node_overrides"
        ).fetchall()
        return {
            r["node_id"]: {
                "node_id": r["node_id"],
                "display_name": r["display_name"],
                "node_kind": r["node_kind"],
                "notes": r["notes"],
                "updated_at": int(r["updated_at"]),
            }
            for r in rows
        }

    async def upsert_node_override(
        self,
        node_id: str,
        display_name: str | None = None,
        node_kind: str | None = None,
        notes: str | None = None,
    ) -> dict[str, Any]:
        ts = int(time.time())
        async with self._lock:
            return await asyncio.to_thread(
                self._upsert_node_override_sync, node_id, display_name, node_kind, notes, ts
            )

    def _upsert_node_override_sync(
        self,
        node_id: str,
        display_name: str | None,
        node_kind: str | None,
        notes: str | None,
        ts: int,
    ) -> dict[str, Any]:
        assert self._conn is not None
        self._conn.execute(
            """
            INSERT INTO node_overrides (node_id, display_name, node_kind, notes, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(node_id) DO UPDATE SET
              display_name = excluded.display_name,
              node_kind = excluded.node_kind,
              notes = excluded.notes,
              updated_at = excluded.updated_at
            """,
            (node_id, display_name, node_kind, notes, ts),
        )
        self._conn.commit()
        return {
            "node_id": node_id,
            "display_name": display_name,
            "node_kind": node_kind,
            "notes": notes,
            "updated_at": ts,
        }

    async def delete_node_override(self, node_id: str) -> bool:
        async with self._lock:
            return await asyncio.to_thread(self._delete_node_override_sync, node_id)

    def _delete_node_override_sync(self, node_id: str) -> bool:
        assert self._conn is not None
        cur = self._conn.execute("DELETE FROM node_overrides WHERE node_id = ?", (node_id,))
        self._conn.commit()
        return cur.rowcount > 0

    # --- IEEE OUI cache (persisted fallback in SQLite) ---

    async def get_oui_cache(self) -> tuple[dict[str, str], int | None]:
        async with self._lock:
            return await asyncio.to_thread(self._get_oui_cache_sync)

    def _get_oui_cache_sync(self) -> tuple[dict[str, str], int | None]:
        assert self._conn is not None
        rows = self._conn.execute("SELECT prefix, vendor FROM oui_cache").fetchall()
        meta_row = self._conn.execute("SELECT value FROM meta WHERE key = 'oui_updated_at'").fetchone()
        updated_at = int(meta_row["value"]) if meta_row and str(meta_row["value"]).isdigit() else None
        return ({r["prefix"]: r["vendor"] for r in rows}, updated_at)

    async def replace_oui_cache(self, entries: dict[str, str], updated_at: int) -> None:
        if not entries:
            return
        async with self._lock:
            await asyncio.to_thread(self._replace_oui_cache_sync, entries, updated_at)

    def _replace_oui_cache_sync(self, entries: dict[str, str], updated_at: int) -> None:
        assert self._conn is not None
        with self._conn:
            self._conn.execute("DELETE FROM oui_cache")
            self._conn.executemany(
                "INSERT INTO oui_cache (prefix, vendor) VALUES (?, ?)",
                entries.items(),
            )
            self._conn.execute(
                """
                INSERT INTO meta (key, value) VALUES ('oui_updated_at', ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value
                """,
                (str(updated_at),),
            )

    async def get_meta(self, key: str, default: str | None = None) -> str | None:
        async with self._lock:
            return await asyncio.to_thread(self._get_meta_sync, key, default)

    def _get_meta_sync(self, key: str, default: str | None = None) -> str | None:
        assert self._conn is not None
        row = self._conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
        return str(row["value"]) if row and row["value"] is not None else default

    async def set_meta(self, key: str, value: str) -> None:
        async with self._lock:
            await asyncio.to_thread(self._set_meta_sync, key, value)

    def _set_meta_sync(self, key: str, value: str) -> None:
        assert self._conn is not None
        with self._conn:
            self._conn.execute(
                """
                INSERT INTO meta (key, value) VALUES (?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value
                """,
                (key, value),
            )
