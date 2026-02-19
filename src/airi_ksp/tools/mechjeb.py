from __future__ import annotations

import json

from pydantic import BaseModel, Field

from airi_ksp.connection import KSPConnection
from airi_ksp.tools.registry import ToolDefinition


class ConfigureAscentParams(BaseModel):
    orbit_altitude: float = Field(description="Target orbit altitude in meters (e.g. 200000 for 200km)")
    orbit_inclination: float = Field(default=0.0, description="Target orbital inclination in degrees")
    turn_start_altitude: float = Field(default=500.0, description="Altitude to begin gravity turn (meters)")
    turn_end_altitude: float = Field(default=70000.0, description="Altitude to end gravity turn (meters)")
    auto_stage: bool = Field(default=True, description="Enable automatic staging during ascent")
    force_roll: bool = Field(default=True, description="Force roll during ascent")
    turn_roll: float = Field(default=90.0, description="Roll angle during gravity turn (degrees)")


class EnableAscentParams(BaseModel):
    pass


class GetAscentStatusParams(BaseModel):
    pass


class CreateCircNodeParams(BaseModel):
    pass


class CreateChangeApoapsisNodeParams(BaseModel):
    altitude: float = Field(description="Target apoapsis altitude in meters (e.g. 300000 for 300km)")


class CreateChangePeriapsisNodeParams(BaseModel):
    altitude: float = Field(description="Target periapsis altitude in meters (e.g. 250000 for 250km)")


class CreateEllipticizeNodeParams(BaseModel):
    apoapsis: float = Field(description="Target apoapsis altitude in meters")
    periapsis: float = Field(description="Target periapsis altitude in meters")


class ExecuteNextNodeParams(BaseModel):
    pass


class GetNodeExecutorStatusParams(BaseModel):
    pass


def make_mechjeb_tools(ksp: KSPConnection) -> list[ToolDefinition]:
    def configure_ascent_autopilot(
        orbit_altitude: float,
        orbit_inclination: float = 0.0,
        turn_start_altitude: float = 500.0,
        turn_end_altitude: float = 70000.0,
        auto_stage: bool = True,
        force_roll: bool = True,
        turn_roll: float = 90.0,
    ) -> str:
        try:
            mj = ksp.mech_jeb
            ap = mj.ascent_autopilot

            ap.desired_orbit_altitude = orbit_altitude
            ap.desired_inclination = orbit_inclination

            # Ascent path settings (classic ascent path)
            path = ap.ascent_path_classic
            ap.ascent_path_index = 0  # Use classic ascent path
            path.turn_start_altitude = turn_start_altitude
            path.turn_end_altitude = turn_end_altitude

            ap.force_roll = force_roll
            if force_roll:
                ap.turn_roll = turn_roll

            ap.autostage = auto_stage

            return json.dumps({
                "status": "ok",
                "configured": {
                    "orbit_altitude": orbit_altitude,
                    "orbit_inclination": orbit_inclination,
                    "turn_start_altitude": turn_start_altitude,
                    "turn_end_altitude": turn_end_altitude,
                    "auto_stage": auto_stage,
                },
            })
        except Exception as e:
            return json.dumps({"error": f"Failed to configure ascent autopilot: {e}"})

    def enable_ascent_autopilot() -> str:
        try:
            mj = ksp.mech_jeb
            ap = mj.ascent_autopilot
            ap.enabled = True
            return json.dumps({"status": "ok", "message": "Ascent autopilot enabled — launch initiated"})
        except Exception as e:
            return json.dumps({"error": f"Failed to enable ascent autopilot: {e}"})

    def get_ascent_status() -> str:
        try:
            mj = ksp.mech_jeb
            ap = mj.ascent_autopilot
            return json.dumps({
                "enabled": ap.enabled,
                "status": ap.status,
            })
        except Exception as e:
            return json.dumps({"error": f"Failed to get ascent status: {e}"})

    def create_circularization_node() -> str:
        try:
            mj = ksp.mech_jeb
            planner = mj.maneuver_planner
            planner.operation_circularize.make_node()
            return json.dumps({"status": "ok", "message": "Circularization node created"})
        except Exception as e:
            return json.dumps({"error": f"Failed to create circularization node: {e}"})

    def create_change_apoapsis_node(altitude: float) -> str:
        try:
            mj = ksp.mech_jeb
            op = mj.maneuver_planner.operation_apoapsis
            op.new_apoapsis = altitude
            op.time_selector.time_reference = mj.TimeReference.periapsis
            op.make_node()
            return json.dumps({
                "status": "ok",
                "message": f"Change-apoapsis node created (target {altitude/1000:.1f} km)",
            })
        except Exception as e:
            return json.dumps({"error": f"Failed to create change-apoapsis node: {e}"})

    def create_change_periapsis_node(altitude: float) -> str:
        try:
            mj = ksp.mech_jeb
            op = mj.maneuver_planner.operation_periapsis
            op.new_periapsis = altitude
            op.time_selector.time_reference = mj.TimeReference.apoapsis
            op.make_node()
            return json.dumps({
                "status": "ok",
                "message": f"Change-periapsis node created (target {altitude/1000:.1f} km)",
            })
        except Exception as e:
            return json.dumps({"error": f"Failed to create change-periapsis node: {e}"})

    def create_ellipticize_node(apoapsis: float, periapsis: float) -> str:
        try:
            mj = ksp.mech_jeb
            op = mj.maneuver_planner.operation_ellipticize
            op.new_apoapsis = apoapsis
            op.new_periapsis = periapsis
            op.make_node()
            return json.dumps({
                "status": "ok",
                "message": f"Ellipticize node created (target {periapsis/1000:.1f} x {apoapsis/1000:.1f} km)",
            })
        except Exception as e:
            return json.dumps({"error": f"Failed to create ellipticize node: {e}"})

    def execute_next_node() -> str:
        try:
            mj = ksp.mech_jeb
            executor = mj.node_executor
            executor.execute_one_node()
            return json.dumps({"status": "ok", "message": "Executing next maneuver node"})
        except Exception as e:
            return json.dumps({"error": f"Failed to execute node: {e}"})

    def get_node_executor_status() -> str:
        try:
            mj = ksp.mech_jeb
            executor = mj.node_executor
            return json.dumps({
                "enabled": executor.enabled,
            })
        except Exception as e:
            return json.dumps({"error": f"Failed to get node executor status: {e}"})

    return [
        ToolDefinition(
            name="configure_ascent_autopilot",
            description="Configure MechJeb ascent autopilot parameters: target orbit altitude/inclination, gravity turn profile, auto-staging. Call enable_ascent_autopilot after this to start.",
            parameters_model=ConfigureAscentParams,
            fn=configure_ascent_autopilot,
        ),
        ToolDefinition(
            name="enable_ascent_autopilot",
            description="Enable MechJeb ascent autopilot and begin the launch sequence. Configure it first with configure_ascent_autopilot.",
            parameters_model=EnableAscentParams,
            fn=enable_ascent_autopilot,
        ),
        ToolDefinition(
            name="get_ascent_status",
            description="Check the current status of the MechJeb ascent autopilot (enabled, status text).",
            parameters_model=GetAscentStatusParams,
            fn=get_ascent_status,
        ),
        ToolDefinition(
            name="create_circularization_node",
            description="Create a circularization maneuver node at the next apoapsis using MechJeb. Makes orbit circular at current altitude. For non-circular orbits use create_change_apoapsis_node, create_change_periapsis_node, or create_ellipticize_node.",
            parameters_model=CreateCircNodeParams,
            fn=create_circularization_node,
        ),
        ToolDefinition(
            name="create_change_apoapsis_node",
            description="Create a maneuver node to change apoapsis to a target altitude. Burns at next periapsis. Use when you need to raise/lower only the apoapsis.",
            parameters_model=CreateChangeApoapsisNodeParams,
            fn=create_change_apoapsis_node,
        ),
        ToolDefinition(
            name="create_change_periapsis_node",
            description="Create a maneuver node to change periapsis to a target altitude. Burns at next apoapsis. Use when you need to raise/lower only the periapsis.",
            parameters_model=CreateChangePeriapsisNodeParams,
            fn=create_change_periapsis_node,
        ),
        ToolDefinition(
            name="create_ellipticize_node",
            description="Create a maneuver node to set both apoapsis and periapsis in one burn. Use this for target orbits like '250km x 300km' where Ap != Pe.",
            parameters_model=CreateEllipticizeNodeParams,
            fn=create_ellipticize_node,
        ),
        ToolDefinition(
            name="execute_next_node",
            description="Execute the next maneuver node using MechJeb node executor.",
            parameters_model=ExecuteNextNodeParams,
            fn=execute_next_node,
        ),
        ToolDefinition(
            name="get_node_executor_status",
            description="Check if the MechJeb node executor is still running.",
            parameters_model=GetNodeExecutorStatusParams,
            fn=get_node_executor_status,
        ),
    ]
