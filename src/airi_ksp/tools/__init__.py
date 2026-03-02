from __future__ import annotations

import json
from typing import Callable

from pydantic import BaseModel, Field

from airi_ksp.connection import KSPConnection
from airi_ksp.tools.registry import ToolDefinition, ToolRegistry
from airi_ksp.tools.flight import make_flight_tools
from airi_ksp.tools.mechjeb import make_mechjeb_tools
from airi_ksp.tools.scene import make_scene_tools
from airi_ksp.tools.staging import make_staging_tools
from airi_ksp.tools.target import make_target_tools
from airi_ksp.tools.vessel import make_vessel_tools
from airi_ksp.tools.warp import make_warp_tools


class AskUserParams(BaseModel):
    question: str = Field(description="The question to ask the user")


def _make_ask_user_tool(ask_fn: Callable[[str], str]) -> ToolDefinition:
    def ask_user(question: str) -> str:
        answer = ask_fn(question)
        return json.dumps({"user_response": answer})

    return ToolDefinition(
        name="ask_user",
        description="Ask the user a question and wait for their reply. Use when you need clarification (e.g. choosing between multiple matching vessels).",
        parameters_model=AskUserParams,
        fn=ask_user,
    )


def build_tool_registry(
    ksp: KSPConnection,
    ask_fn: Callable[[str], str],
) -> ToolRegistry:
    """Build a ToolRegistry with all tools wired to the given kRPC connection."""
    registry = ToolRegistry()

    registry.register(_make_ask_user_tool(ask_fn))

    for tool in make_vessel_tools(ksp):
        registry.register(tool)
    for tool in make_scene_tools(ksp):
        registry.register(tool)
    for tool in make_flight_tools(ksp):
        registry.register(tool)
    for tool in make_mechjeb_tools(ksp):
        registry.register(tool)
    for tool in make_staging_tools(ksp):
        registry.register(tool)
    for tool in make_target_tools(ksp):
        registry.register(tool)
    for tool in make_warp_tools(ksp):
        registry.register(tool)

    return registry
