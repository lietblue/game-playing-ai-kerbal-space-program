// suicide_burn.ks - constant-throttle powered descent for vacuum / thin atm bodies.
// Strategy: hold retrograde, ignite when distance-to-stop equals altitude AGL.

LOCAL FINAL_ALT IS {{final_altitude_m}}.
LOCAL MARGIN IS {{safety_margin_m}}.

CLEARSCREEN.
PRINT "Suicide burn: target final " + FINAL_ALT + " m (margin " + MARGIN + " m)".

SAS OFF.
RCS ON.
LOCK STEERING TO SHIP:RETROGRADE.
LOCK THROTTLE TO 0.

// Wait for the steering to settle.
WAIT UNTIL VANG(SHIP:FACING:VECTOR, SHIP:RETROGRADE:VECTOR) < 1.

// Compute stopping distance with a current-mass kinematic model. We treat
// gravity as constant over the descent; for a more accurate burn use the
// Tsiolkovsky equation and integrate. (See KOS_DOC/tutorials/exenode.)
LOCK G_HERE TO BODY:MU / (BODY:RADIUS + SHIP:ALTITUDE)^2.
LOCK A_NET TO MAX(0.01, SHIP:MAXTHRUST / SHIP:MASS - G_HERE).
LOCK V_DOWN TO ABS(SHIP:VERTICALSPEED).
LOCK STOP_DIST TO V_DOWN^2 / (2 * A_NET).

PRINT "Falling; waiting for ignition cue.".

UNTIL SHIP:VERTICALSPEED >= -0.5 AND ALT:RADAR < FINAL_ALT + 5 {
  IF ALT:RADAR <= STOP_DIST + MARGIN {
    LOCK THROTTLE TO 1.
  }
  WAIT 0.02.
}

LOCK THROTTLE TO 0.
UNLOCK STEERING.
UNLOCK THROTTLE.
SAS ON.

PRINT "Touchdown at " + ROUND(ALT:RADAR, 1) + " m AGL".
