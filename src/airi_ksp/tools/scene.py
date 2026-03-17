from __future__ import annotations

import json

from pydantic import BaseModel, Field

from airi_ksp.connection import KSPConnection
from airi_ksp.tools.registry import ToolDefinition


class GetCurrentSceneParams(BaseModel):
    pass


class LoadSpaceCenterParams(BaseModel):
    pass


class LoadTrackingStationParams(BaseModel):
    pass


class SetCameraModeParams(BaseModel):
    mode: str = Field(
        description="Camera mode: 'automatic', 'free', 'chase', 'locked', 'orbital', 'iva', 'map'"
    )


class GetCameraInfoParams(BaseModel):
    pass


def make_scene_tools(ksp: KSPConnection) -> list[ToolDefinition]:
    _CAMERA_MODES = {
        'automatic',
        'free',
        'chase',
        'locked',
        'orbital',
        'iva',
        'map',
    }

    def get_current_scene() -> str:
        try:
            scene = ksp.conn.krpc.current_game_scene
            return json.dumps({'scene': scene.name})
        except Exception as e:
            return json.dumps({'error': f'Failed to get current scene: {e}'})

    def load_space_center() -> str:
        try:
            ksp.space_center.load_space_center()
            return json.dumps({'status': 'ok', 'message': 'Switched to Space Center'})
        except Exception as e:
            return json.dumps({'error': f'Failed to load Space Center: {e}'})

    def load_tracking_station() -> str:
        try:
            # kRPC doesn't have a direct load_tracking_station, but switching
            # to map view from space center effectively shows tracking station.
            # We can load space center then switch camera to map.
            ksp.space_center.load_space_center()
            return json.dumps(
                {
                    'status': 'ok',
                    'message': "Switched to Space Center (use set_camera_mode('map') in flight for map view)",
                }
            )
        except Exception as e:
            return json.dumps({'error': f'Failed to load tracking station: {e}'})

    def set_camera_mode(mode: str) -> str:
        mode_lower = mode.lower()
        if mode_lower not in _CAMERA_MODES:
            return json.dumps(
                {
                    'error': f"Unknown camera mode '{mode}'. Valid: {sorted(_CAMERA_MODES)}"
                }
            )
        try:
            from krpc.services.spacecenter import CameraMode

            mode_enum = getattr(CameraMode, mode_lower)
            ksp.space_center.camera.mode = mode_enum
            return json.dumps({'status': 'ok', 'mode': mode_lower})
        except Exception as e:
            return json.dumps({'error': f'Failed to set camera mode: {e}'})

    def get_camera_info() -> str:
        try:
            cam = ksp.space_center.camera
            info: dict = {'mode': cam.mode.name}
            try:
                info['focussed_vessel'] = cam.focussed_vessel.name
            except Exception:
                pass
            try:
                info['focussed_body'] = cam.focussed_body.name
            except Exception:
                pass
            return json.dumps(info)
        except Exception as e:
            return json.dumps({'error': f'Failed to get camera info: {e}'})

    return [
        ToolDefinition(
            name='get_current_scene',
            description="Get the current game scene: 'space_center', 'flight', 'tracking_station', 'editor_vab', or 'editor_sph'.",
            parameters_model=GetCurrentSceneParams,
            fn=get_current_scene,
        ),
        ToolDefinition(
            name='load_space_center',
            description='Switch the view to the Space Center. Required before launching a vessel from VAB/SPH.',
            parameters_model=LoadSpaceCenterParams,
            fn=load_space_center,
        ),
        ToolDefinition(
            name='set_camera_mode',
            description="Set the camera mode during flight: 'automatic', 'free', 'chase', 'locked', 'orbital', 'iva', or 'map' (opens map view).",
            parameters_model=SetCameraModeParams,
            fn=set_camera_mode,
        ),
        ToolDefinition(
            name='get_camera_info',
            description="Get current camera mode and what it's focused on (vessel or body).",
            parameters_model=GetCameraInfoParams,
            fn=get_camera_info,
        ),
    ]
