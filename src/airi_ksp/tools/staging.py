from __future__ import annotations

import json

from pydantic import BaseModel

from airi_ksp.connection import KSPConnection
from airi_ksp.tools.registry import ToolDefinition


class ActivateNextStageParams(BaseModel):
    pass


def make_staging_tools(ksp: KSPConnection) -> list[ToolDefinition]:
    def activate_next_stage() -> str:
        try:
            v = ksp.vessel
            v.control.activate_next_stage()
            return json.dumps(
                {
                    'status': 'ok',
                    'current_stage': v.control.current_stage,
                }
            )
        except Exception as e:
            return json.dumps({'error': f'Failed to activate stage: {e}'})

    return [
        ToolDefinition(
            name='activate_next_stage',
            description='Activate the next stage of the current vessel (decouple, ignite engines, etc.).',
            parameters_model=ActivateNextStageParams,
            fn=activate_next_stage,
        ),
    ]
