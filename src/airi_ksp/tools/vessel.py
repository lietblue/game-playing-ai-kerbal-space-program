from __future__ import annotations

import json

from pydantic import BaseModel, Field

from airi_ksp.connection import KSPConnection
from airi_ksp.tools.registry import ToolDefinition


class SearchVesselsParams(BaseModel):
    query: str = Field(description="Substring to search for in vessel names (case-insensitive)")


class LaunchVesselFromVABParams(BaseModel):
    name: str = Field(description="Exact name of the craft file in VAB to launch")


class GetVesselInfoParams(BaseModel):
    pass


def make_vessel_tools(ksp: KSPConnection) -> list[ToolDefinition]:
    def search_vessels(query: str) -> str:
        try:
            vessels = ksp.space_center.launchable_vessels("VAB")
            matches = [v for v in vessels if query.lower() in v.lower()]
            if not matches:
                return json.dumps({"matches": [], "message": f"No VAB vessels matching '{query}'"})
            return json.dumps({"matches": matches, "count": len(matches)})
        except Exception as e:
            return json.dumps({"error": f"Failed to search vessels: {e}"})

    def launch_vessel_from_vab(name: str) -> str:
        try:
            ksp.space_center.launch_vessel_from_vab(name)
            return json.dumps({"status": "ok", "message": f"Launched '{name}' from VAB"})
        except Exception as e:
            return json.dumps({"error": f"Failed to launch '{name}': {e}"})

    def get_vessel_info() -> str:
        try:
            v = ksp.vessel
            return json.dumps({
                "name": v.name,
                "type": v.type.name,
                "situation": v.situation.name,
                "mass": round(v.mass, 2),
                "dry_mass": round(v.dry_mass, 2),
                "met": round(v.met, 1),
                "biome": v.biome,
            })
        except Exception as e:
            return json.dumps({"error": f"Failed to get vessel info: {e}"})

    return [
        ToolDefinition(
            name="search_vessels",
            description="Search for craft files in the VAB by name (case-insensitive substring match). Returns list of matching vessel names.",
            parameters_model=SearchVesselsParams,
            fn=search_vessels,
        ),
        ToolDefinition(
            name="launch_vessel_from_vab",
            description="Load a vessel from the VAB and place it on the launch pad. Use the exact name returned by search_vessels.",
            parameters_model=LaunchVesselFromVABParams,
            fn=launch_vessel_from_vab,
        ),
        ToolDefinition(
            name="get_vessel_info",
            description="Get basic info about the currently active vessel: name, type, situation, mass, MET.",
            parameters_model=GetVesselInfoParams,
            fn=get_vessel_info,
        ),
    ]
