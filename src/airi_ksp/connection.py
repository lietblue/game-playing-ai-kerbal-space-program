from __future__ import annotations

import krpc

from airi_ksp.config import Config


class KSPConnection:
    """Thin wrapper around a kRPC connection."""

    def __init__(self, conn: krpc.Client) -> None:
        self._conn = conn

    @classmethod
    def from_config(cls, cfg: Config) -> KSPConnection:
        conn = krpc.connect(
            name='airi-ksp',
            address=cfg.krpc_address,
            rpc_port=cfg.krpc_rpc_port,
            stream_port=cfg.krpc_stream_port,
        )
        return cls(conn)

    @property
    def conn(self) -> krpc.Client:
        return self._conn

    @property
    def space_center(self):
        return self._conn.space_center

    @property
    def mech_jeb(self):
        return self._conn.mech_jeb

    @property
    def vessel(self):
        return self._conn.space_center.active_vessel

    @property
    def krpc_version(self) -> str:
        return self._conn.krpc.get_status().version

    def close(self) -> None:
        self._conn.close()
