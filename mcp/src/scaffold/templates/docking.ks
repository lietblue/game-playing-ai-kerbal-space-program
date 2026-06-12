// docking.ks - RCS final-approach docking from inside ~50 m
// Pre-conditions: TARGET is the destination port, SHIP:CONTROLPART is OUR port.

LOCAL APPROACH_SPEED IS {{approach_speed}}.
LOCAL FINAL_DISTANCE IS {{final_distance_m}}.

CLEARSCREEN.
PRINT "Docking approach: closing at " + APPROACH_SPEED + " m/s, finish at " + FINAL_DISTANCE + " m".

IF NOT HASTARGET {
  PRINT "ABORT: no TARGET selected".
  PRINT 1 / 0.
}

SAS OFF.
RCS ON.

// Aim our control part at the target port (anti-target = port-to-port axis).
LOCK STEERING TO LOOKDIRUP(-TARGET:FACING:VECTOR, TARGET:FACING:TOPVECTOR).

// Track relative position + velocity each tick.
LOCK REL_POS TO TARGET:POSITION - SHIP:POSITION.
LOCK DISTANCE TO REL_POS:MAG.
LOCK REL_VEL TO TARGET:VELOCITY:ORBIT - SHIP:VELOCITY:ORBIT.

UNTIL DISTANCE < FINAL_DISTANCE {
  // Decompose the velocity error into the docking-axis component and the
  // off-axis (lateral) component, and null both with translational RCS.
  LOCAL AXIS IS REL_POS:NORMALIZED.
  LOCAL CLOSE_RATE IS VDOT(AXIS, REL_VEL).
  LOCAL DESIRED_RATE IS MIN(APPROACH_SPEED, MAX(0.05, DISTANCE * 0.1)).
  LOCAL AXIAL_ERR IS DESIRED_RATE - (-CLOSE_RATE).
  LOCAL LATERAL IS REL_VEL + AXIS * CLOSE_RATE.

  // Convert errors from world frame into ship-control frame.
  LOCAL FORE IS VDOT(AXIS, SHIP:FACING:VECTOR).
  LOCAL TOP IS VDOT(AXIS, SHIP:FACING:TOPVECTOR).
  LOCAL STAR IS VDOT(AXIS, SHIP:FACING:STARVECTOR).

  SET SHIP:CONTROL:FORE TO MIN(1, MAX(-1, AXIAL_ERR * FORE)).
  SET SHIP:CONTROL:TOP TO MIN(1, MAX(-1, -VDOT(LATERAL, SHIP:FACING:TOPVECTOR))).
  SET SHIP:CONTROL:STARBOARD TO MIN(1, MAX(-1, -VDOT(LATERAL, SHIP:FACING:STARVECTOR))).

  WAIT 0.05.
}

SET SHIP:CONTROL:FORE TO 0.
SET SHIP:CONTROL:TOP TO 0.
SET SHIP:CONTROL:STARBOARD TO 0.
UNLOCK STEERING.
RCS OFF.
SAS ON.

PRINT "Docking complete at " + ROUND(DISTANCE, 2) + " m".
