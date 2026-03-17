from __future__ import annotations

import json
from typing import Optional

from pydantic import BaseModel, Field

from airi_ksp.connection import KSPConnection
from airi_ksp.tools.registry import ToolDefinition


class SearchVesselsParams(BaseModel):
    query: str = Field(
        description='Substring to search for in vessel names (case-insensitive)'
    )


class LaunchVesselFromVABParams(BaseModel):
    name: str = Field(description='Exact name of the craft file in VAB to launch')


class GetVesselInfoParams(BaseModel):
    pass


class ListBodiesParams(BaseModel):
    pass


class ListVesselsParams(BaseModel):
    body: Optional[str] = Field(
        default=None,
        description="Filter by celestial body name (e.g. 'Kerbin', 'Mun'). If omitted, lists all vessels.",
    )
    vessel_type: Optional[str] = Field(
        default=None,
        description="Filter by vessel type (e.g. 'ship', 'probe', 'station', 'debris'). If omitted, excludes debris/flags by default.",
    )


class SwitchVesselParams(BaseModel):
    name: str = Field(
        description='Exact name of the vessel to switch to (use the name from list_vessels)'
    )


def make_vessel_tools(ksp: KSPConnection) -> list[ToolDefinition]:
    def search_vessels(query: str) -> str:
        try:
            vessels = ksp.space_center.launchable_vessels('VAB')
            matches = [v for v in vessels if query.lower() in v.lower()]
            if not matches:
                return json.dumps(
                    {'matches': [], 'message': f"No VAB vessels matching '{query}'"}
                )
            return json.dumps({'matches': matches, 'count': len(matches)})
        except Exception as e:
            return json.dumps({'error': f'Failed to search vessels: {e}'})

    def launch_vessel_from_vab(name: str) -> str:
        try:
            ksp.space_center.launch_vessel_from_vab(name)
            return json.dumps(
                {'status': 'ok', 'message': f"Launched '{name}' from VAB"}
            )
        except Exception as e:
            return json.dumps({'error': f"Failed to launch '{name}': {e}"})

    def get_vessel_info() -> str:
        try:
            v = ksp.vessel
            return json.dumps(
                {
                    'name': v.name,
                    'type': v.type.name,
                    'situation': v.situation.name,
                    'mass': round(v.mass, 2),
                    'dry_mass': round(v.dry_mass, 2),
                    'met': round(v.met, 1),
                    'biome': v.biome,
                }
            )
        except Exception as e:
            return json.dumps({'error': f'Failed to get vessel info: {e}'})

    _HIDDEN_TYPES = {
        'debris',
        'flag',
        'space_object',
        'unknown',
        'deployed_ground_part',
        'deployed_science_controller',
        'deployed_science_part',
        'dropped_part',
        'eva',
    }

    def list_bodies() -> str:
        try:
            bodies = ksp.space_center.bodies
            result = []
            for name, body in bodies.items():
                info: dict = {
                    'name': name,
                    'is_star': body.is_star,
                    'has_atmosphere': body.has_atmosphere,
                    'equatorial_radius_km': round(body.equatorial_radius / 1000, 1),
                }
                if body.has_atmosphere:
                    info['atmosphere_depth_km'] = round(body.atmosphere_depth / 1000, 1)
                sats = body.satellites
                if sats:
                    info['satellites'] = [s.name for s in sats]
                result.append(info)
            return json.dumps({'bodies': result, 'count': len(result)})
        except Exception as e:
            return json.dumps({'error': f'Failed to list bodies: {e}'})

    def list_vessels(body: str | None = None, vessel_type: str | None = None) -> str:
        try:
            all_vessels = ksp.space_center.vessels
            result = []
            for v in all_vessels:
                vtype = v.type.name
                # Default filter: skip debris/flags/etc unless explicitly requested
                if vessel_type is None and vtype in _HIDDEN_TYPES:
                    continue
                if vessel_type is not None and vtype != vessel_type:
                    continue
                orbit_body = v.orbit.body.name
                if body is not None and orbit_body.lower() != body.lower():
                    continue
                info: dict = {
                    'name': v.name,
                    'type': vtype,
                    'situation': v.situation.name,
                    'body': orbit_body,
                }
                # Add orbital info for orbiting/sub-orbital vessels
                if v.situation.name in ('orbiting', 'sub_orbital', 'escaping'):
                    info['apoapsis_km'] = round(v.orbit.apoapsis_altitude / 1000, 1)
                    info['periapsis_km'] = round(v.orbit.periapsis_altitude / 1000, 1)
                    info['inclination'] = round(v.orbit.inclination, 2)
                result.append(info)
            return json.dumps({'vessels': result, 'count': len(result)})
        except Exception as e:
            return json.dumps({'error': f'Failed to list vessels: {e}'})

    def switch_vessel(name: str) -> str:
        try:
            for v in ksp.space_center.vessels:
                if v.name == name:
                    ksp.space_center.active_vessel = v
                    return json.dumps(
                        {
                            'status': 'ok',
                            'message': f"Switched to '{name}'",
                            'situation': v.situation.name,
                            'body': v.orbit.body.name,
                        }
                    )
            return json.dumps({'error': f"No vessel named '{name}' found"})
        except Exception as e:
            return json.dumps({'error': f'Failed to switch vessel: {e}'})

    return [
        ToolDefinition(
            name='search_vessels',
            description='Search for craft files in the VAB by name (case-insensitive substring match). Returns list of matching vessel names.',
            parameters_model=SearchVesselsParams,
            fn=search_vessels,
        ),
        ToolDefinition(
            name='launch_vessel_from_vab',
            description='Load a vessel from the VAB and place it on the launch pad. Use the exact name returned by search_vessels.',
            parameters_model=LaunchVesselFromVABParams,
            fn=launch_vessel_from_vab,
        ),
        ToolDefinition(
            name='get_vessel_info',
            description='Get basic info about the currently active vessel: name, type, situation, mass, MET.',
            parameters_model=GetVesselInfoParams,
            fn=get_vessel_info,
        ),
        ToolDefinition(
            name='list_bodies',
            description='List all celestial bodies in the game (planets, moons, stars) with basic info and their satellites.',
            parameters_model=ListBodiesParams,
            fn=list_bodies,
        ),
        ToolDefinition(
            name='list_vessels',
            description="List all vessels in the game. Optionally filter by celestial body (e.g. 'Kerbin') and/or vessel type (e.g. 'probe', 'ship', 'station'). By default hides debris/flags. Shows orbital parameters for orbiting vessels.",
            parameters_model=ListVesselsParams,
            fn=list_vessels,
        ),
        ToolDefinition(
            name='switch_vessel',
            description='Switch active control to a different vessel by exact name. Use the name from list_vessels. After switching, you can operate on it with flight/mechjeb tools.',
            parameters_model=SwitchVesselParams,
            fn=switch_vessel,
        ),
    ]
