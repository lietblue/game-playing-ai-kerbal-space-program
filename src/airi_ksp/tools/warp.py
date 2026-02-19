from __future__ import annotations

import json
import time

from pydantic import BaseModel, Field

from airi_ksp.connection import KSPConnection
from airi_ksp.tools.registry import ToolDefinition


class WaitSecondsParams(BaseModel):
    seconds: float = Field(description="Number of real-time seconds to wait")


class WarpToParams(BaseModel):
    ut: float = Field(description="Universal time to warp to (seconds)")


def make_warp_tools(ksp: KSPConnection) -> list[ToolDefinition]:
    def wait_seconds(seconds: float) -> str:
        time.sleep(seconds)
        return json.dumps({"status": "ok", "waited": seconds})

    def warp_to(ut: float) -> str:
        try:
            ksp.space_center.warp_to(ut)
            return json.dumps({"status": "ok", "warped_to_ut": ut})
        except Exception as e:
            return json.dumps({"error": f"Failed to warp: {e}"})

    return [
        ToolDefinition(
            name="wait_seconds",
            description="Wait for a specified number of real-time seconds. Use this to poll status during long operations (e.g. wait 15 seconds then check ascent status).",
            parameters_model=WaitSecondsParams,
            fn=wait_seconds,
        ),
        ToolDefinition(
            name="warp_to",
            description="Time-warp to a specific universal time (UT). Useful for warping to maneuver nodes.",
            parameters_model=WarpToParams,
            fn=warp_to,
        ),
    ]
