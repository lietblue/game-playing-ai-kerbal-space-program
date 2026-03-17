from __future__ import annotations

import json
from typing import Literal

from pydantic import BaseModel, Field

from airi_ksp.connection import KSPConnection
from airi_ksp.tools.registry import ToolDefinition


class SetTargetVesselParams(BaseModel):
    name: str = Field(description='Exact name of the vessel to set as target')


class SetTargetBodyParams(BaseModel):
    name: str = Field(
        description="Name of the celestial body to set as target (e.g. 'Mun', 'Duna')"
    )


class ClearTargetParams(BaseModel):
    pass


class GetTargetInfoParams(BaseModel):
    pass


class ListDockingPortsParams(BaseModel):
    vessel: Literal['self', 'target'] = Field(
        default='self',
        description="Which vessel's docking ports to list: 'self' for active vessel, 'target' for target vessel",
    )


class PrepareDockingPortParams(BaseModel):
    port_index: int = Field(
        description='Index of the docking port on own vessel (from list_docking_ports)'
    )


class SetTargetDockingPortParams(BaseModel):
    port_index: int = Field(
        description='Index of the docking port on target vessel (from list_docking_ports)'
    )


def make_target_tools(ksp: KSPConnection) -> list[ToolDefinition]:
    def set_target_vessel(name: str) -> str:
        try:
            for v in ksp.space_center.vessels:
                if v.name == name:
                    ksp.space_center.target_vessel = v
                    return json.dumps(
                        {
                            'status': 'ok',
                            'message': f"Target set to vessel '{name}'",
                            'target_orbit': {
                                'body': v.orbit.body.name,
                                'apoapsis': v.orbit.apoapsis_altitude,
                                'periapsis': v.orbit.periapsis_altitude,
                                'inclination': v.orbit.inclination,
                            },
                        }
                    )
            return json.dumps(
                {
                    'error': f"No vessel found with exact name '{name}'. Use list_vessels to find available vessels."
                }
            )
        except Exception as e:
            return json.dumps({'error': f'Failed to set target vessel: {e}'})

    def set_target_body(name: str) -> str:
        try:
            bodies = ksp.space_center.bodies
            if name not in bodies:
                available = list(bodies.keys())
                return json.dumps(
                    {'error': f"Unknown body '{name}'. Available: {available}"}
                )
            ksp.space_center.target_body = bodies[name]
            return json.dumps(
                {
                    'status': 'ok',
                    'message': f"Target set to celestial body '{name}'",
                }
            )
        except Exception as e:
            return json.dumps({'error': f'Failed to set target body: {e}'})

    def clear_target() -> str:
        try:
            ksp.space_center.clear_target()
            return json.dumps({'status': 'ok', 'message': 'Target cleared'})
        except Exception as e:
            return json.dumps({'error': f'Failed to clear target: {e}'})

    def get_target_info() -> str:
        try:
            sc = ksp.space_center
            tv = sc.target_vessel
            tb = sc.target_body

            if tv is not None:
                info: dict = {
                    'type': 'vessel',
                    'name': tv.name,
                    'vessel_type': tv.type.name,
                    'situation': tv.situation.name,
                    'orbit': {
                        'body': tv.orbit.body.name,
                        'apoapsis_km': round(tv.orbit.apoapsis_altitude / 1000, 2),
                        'periapsis_km': round(tv.orbit.periapsis_altitude / 1000, 2),
                        'inclination': round(tv.orbit.inclination, 4),
                    },
                }
                # Add relative info if in same SOI as active vessel
                active = ksp.vessel
                if active.orbit.body == tv.orbit.body:
                    info['relative_inclination'] = round(
                        tv.orbit.relative_inclination(active.orbit), 4
                    )
                    # Get closest approach info from active vessel's orbit
                    try:
                        info['distance_at_closest_approach'] = round(
                            active.orbit.distance_at_closest_approach(tv.orbit), 1
                        )
                        info['time_of_closest_approach'] = round(
                            active.orbit.time_of_closest_approach(tv.orbit), 1
                        )
                    except Exception:
                        pass  # May not be available in all situations
                return json.dumps(info)
            elif tb is not None:
                return json.dumps(
                    {
                        'type': 'body',
                        'name': tb.name,
                        'orbit': {
                            'body': tb.orbit.body.name if tb.orbit else None,
                            'apoapsis_km': round(tb.orbit.apoapsis_altitude / 1000, 2)
                            if tb.orbit
                            else None,
                            'periapsis_km': round(tb.orbit.periapsis_altitude / 1000, 2)
                            if tb.orbit
                            else None,
                        }
                        if tb.orbit
                        else None,
                    }
                )
            else:
                return json.dumps(
                    {'status': 'no_target', 'message': 'No target is currently set'}
                )
        except Exception as e:
            return json.dumps({'error': f'Failed to get target info: {e}'})

    def list_docking_ports(vessel: str = 'self') -> str:
        try:
            if vessel == 'self':
                v = ksp.vessel
                label = 'active vessel'
            elif vessel == 'target':
                tv = ksp.space_center.target_vessel
                if tv is None:
                    return json.dumps(
                        {'error': 'No target vessel set. Use set_target_vessel first.'}
                    )
                v = tv
                label = f"target vessel '{v.name}'"
            else:
                return json.dumps({'error': "vessel must be 'self' or 'target'"})

            ports = v.parts.docking_ports
            if not ports:
                return json.dumps(
                    {'ports': [], 'message': f'No docking ports found on {label}'}
                )

            port_list = []
            for i, port in enumerate(ports):
                port_info = {
                    'index': i,
                    'name': port.name,
                    'title': port.part.title,
                    'state': port.state.name,
                    'has_shield': port.has_shield,
                }
                if port.has_shield:
                    port_info['shielded'] = port.shielded
                try:
                    port_info['tag'] = port.part.tag
                except Exception:
                    pass
                port_list.append(port_info)

            return json.dumps(
                {
                    'vessel': label,
                    'port_count': len(port_list),
                    'ports': port_list,
                }
            )
        except Exception as e:
            return json.dumps({'error': f'Failed to list docking ports: {e}'})

    def prepare_docking_port(port_index: int) -> str:
        try:
            v = ksp.vessel
            ports = v.parts.docking_ports
            if port_index < 0 or port_index >= len(ports):
                return json.dumps(
                    {
                        'error': f'Invalid port index {port_index}. Available: 0-{len(ports) - 1}'
                    }
                )

            port = ports[port_index]

            # Set control from this docking port
            v.parts.controlling = port.part

            # Open shield if present and closed
            shield_msg = ''
            if port.has_shield and port.shielded:
                port.shielded = False
                shield_msg = ', shield opened'

            return json.dumps(
                {
                    'status': 'ok',
                    'message': f"Control set to docking port '{port.part.title}' (index {port_index}){shield_msg}",
                    'port_state': port.state.name,
                }
            )
        except Exception as e:
            return json.dumps({'error': f'Failed to prepare docking port: {e}'})

    def set_target_docking_port(port_index: int) -> str:
        try:
            tv = ksp.space_center.target_vessel
            if tv is None:
                return json.dumps(
                    {'error': 'No target vessel set. Use set_target_vessel first.'}
                )

            ports = tv.parts.docking_ports
            if port_index < 0 or port_index >= len(ports):
                return json.dumps(
                    {
                        'error': f'Invalid port index {port_index}. Available: 0-{len(ports) - 1}'
                    }
                )

            port = ports[port_index]
            ksp.space_center.target_docking_port = port

            return json.dumps(
                {
                    'status': 'ok',
                    'message': f"Target docking port set to '{port.part.title}' (index {port_index}) on '{tv.name}'",
                    'port_state': port.state.name,
                }
            )
        except Exception as e:
            return json.dumps({'error': f'Failed to set target docking port: {e}'})

    return [
        ToolDefinition(
            name='set_target_vessel',
            description='Set a vessel as the navigation target. Use list_vessels to find the exact name first.',
            parameters_model=SetTargetVesselParams,
            fn=set_target_vessel,
        ),
        ToolDefinition(
            name='set_target_body',
            description='Set a celestial body as the navigation target (e.g. Mun, Minmus, Duna). Required before creating transfer nodes.',
            parameters_model=SetTargetBodyParams,
            fn=set_target_body,
        ),
        ToolDefinition(
            name='clear_target',
            description='Clear the current navigation target.',
            parameters_model=ClearTargetParams,
            fn=clear_target,
        ),
        ToolDefinition(
            name='get_target_info',
            description='Get information about the current target: name, type, orbit, relative inclination, closest approach distance/time (if same SOI).',
            parameters_model=GetTargetInfoParams,
            fn=get_target_info,
        ),
        ToolDefinition(
            name='list_docking_ports',
            description="List all docking ports on a vessel. Use vessel='self' for active vessel, vessel='target' for target vessel. Shows port name, state (ready/docked/etc), shield status.",
            parameters_model=ListDockingPortsParams,
            fn=list_docking_ports,
        ),
        ToolDefinition(
            name='prepare_docking_port',
            description="Prepare own docking port for docking: sets 'control from here' and opens shield if present. Call list_docking_ports('self') first to find the port index.",
            parameters_model=PrepareDockingPortParams,
            fn=prepare_docking_port,
        ),
        ToolDefinition(
            name='set_target_docking_port',
            description="Set a docking port on the target vessel as the docking target. Call list_docking_ports('target') first to find the port index.",
            parameters_model=SetTargetDockingPortParams,
            fn=set_target_docking_port,
        ),
    ]
