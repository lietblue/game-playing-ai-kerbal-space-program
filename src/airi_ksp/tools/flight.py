from __future__ import annotations

import json

from pydantic import BaseModel

from airi_ksp.connection import KSPConnection
from airi_ksp.tools.registry import ToolDefinition


class GetTelemetryParams(BaseModel):
    pass


class GetOrbitInfoParams(BaseModel):
    pass


def make_flight_tools(ksp: KSPConnection) -> list[ToolDefinition]:
    def get_telemetry() -> str:
        try:
            v = ksp.vessel
            flight = v.flight()
            orbit = v.orbit
            return json.dumps(
                {
                    'altitude': round(flight.mean_altitude, 1),
                    'surface_altitude': round(flight.surface_altitude, 1),
                    'speed': round(flight.speed, 1),
                    'vertical_speed': round(flight.vertical_speed, 1),
                    'horizontal_speed': round(flight.horizontal_speed, 1),
                    'apoapsis': round(orbit.apoapsis_altitude, 1),
                    'periapsis': round(orbit.periapsis_altitude, 1),
                    'inclination': round(orbit.inclination, 3),
                    'eccentricity': round(orbit.eccentricity, 6),
                }
            )
        except Exception as e:
            return json.dumps({'error': f'Failed to get telemetry: {e}'})

    def get_orbit_info() -> str:
        try:
            orbit = ksp.vessel.orbit
            return json.dumps(
                {
                    'body': orbit.body.name,
                    'apoapsis_altitude': round(orbit.apoapsis_altitude, 1),
                    'periapsis_altitude': round(orbit.periapsis_altitude, 1),
                    'semi_major_axis': round(orbit.semi_major_axis, 1),
                    'eccentricity': round(orbit.eccentricity, 6),
                    'inclination': round(orbit.inclination, 3),
                    'longitude_of_ascending_node': round(
                        orbit.longitude_of_ascending_node, 3
                    ),
                    'argument_of_periapsis': round(orbit.argument_of_periapsis, 3),
                    'epoch': round(orbit.epoch, 1),
                    'period': round(orbit.period, 1),
                    'time_to_apoapsis': round(orbit.time_to_apoapsis, 1),
                    'time_to_periapsis': round(orbit.time_to_periapsis, 1),
                }
            )
        except Exception as e:
            return json.dumps({'error': f'Failed to get orbit info: {e}'})

    return [
        ToolDefinition(
            name='get_telemetry',
            description='Get current flight telemetry: altitude, speed, apoapsis, periapsis, inclination, eccentricity.',
            parameters_model=GetTelemetryParams,
            fn=get_telemetry,
        ),
        ToolDefinition(
            name='get_orbit_info',
            description='Get detailed orbital elements: semi-major axis, eccentricity, inclination, LAN, argument of periapsis, period, time to apoapsis/periapsis.',
            parameters_model=GetOrbitInfoParams,
            fn=get_orbit_info,
        ),
    ]
