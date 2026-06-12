// hohmann_transfer.ks - same-plane Hohmann transfer to a new circular altitude
// Uses NEXTNODE so the burn can be inspected on the navball before launch.

LOCAL TARGET_ALT IS {{target_altitude_m}}.
LOCAL RAISE_FIRST IS {{raise_first}}.

CLEARSCREEN.
PRINT "Hohmann transfer to " + TARGET_ALT + " m circular".

LOCAL MU IS BODY:MU.
LOCAL RB IS BODY:RADIUS.
LOCAL R1 IS RB + SHIP:ALTITUDE.
LOCAL R2 IS RB + TARGET_ALT.

// Velocity at the current orbit (assumed circular) and at the perigee of
// the transfer ellipse. Difference = first burn delta-v.
LOCAL V1 IS SQRT(MU / R1).
LOCAL V_TX IS SQRT(MU * (2 / R1 - 2 / (R1 + R2))).
LOCAL DV1 IS V_TX - V1.

// Velocity at the apogee of the transfer and at the final circular orbit.
LOCAL V_TY IS SQRT(MU * (2 / R2 - 2 / (R1 + R2))).
LOCAL V2 IS SQRT(MU / R2).
LOCAL DV2 IS V2 - V_TY.

PRINT "DV1=" + ROUND(DV1, 2) + " DV2=" + ROUND(DV2, 2).

// Plant the first node half an orbit ahead so the navball shows it cleanly.
LOCAL NODE_TIME IS TIME:SECONDS + ETA:APOAPSIS.
IF NOT RAISE_FIRST {
  SET NODE_TIME TO TIME:SECONDS + ETA:PERIAPSIS.
}
LOCAL ND IS NODE(NODE_TIME, 0, 0, DV1).
ADD ND.

// Execute node #1.
RUN_NODE().

// Coast to the apogee of the transfer ellipse, then plant + run node #2.
WAIT UNTIL ETA:APOAPSIS < 60.
LOCAL ND2 IS NODE(TIME:SECONDS + ETA:APOAPSIS, 0, 0, DV2).
ADD ND2.
RUN_NODE().

UNLOCK STEERING.
UNLOCK THROTTLE.
PRINT "Transfer complete: " + ROUND(SHIP:PERIAPSIS) + " x " + ROUND(SHIP:APOAPSIS) + " m".

// ---------------------------------------------------------------------------
// Local helper: execute the next node with a simple burn-time / vdot rule.
FUNCTION RUN_NODE {
  LOCAL N IS NEXTNODE.
  LOCAL ACC IS SHIP:MAXTHRUST / SHIP:MASS.
  IF ACC = 0 { PRINT "No thrust available!". RETURN. }
  LOCAL BURN_T IS ABS(N:DELTAV:MAG) / ACC.
  PRINT "Node burn: " + ROUND(N:DELTAV:MAG, 1) + " m/s in " + ROUND(BURN_T, 1) + " s".

  LOCK STEERING TO N:DELTAV.
  WAIT UNTIL VANG(N:DELTAV, SHIP:FACING:VECTOR) < 0.5.
  WAIT UNTIL N:ETA <= BURN_T / 2.

  LOCAL DV0 IS N:DELTAV.
  LOCAL TSET IS 0.
  LOCK THROTTLE TO TSET.
  LOCAL DONE IS FALSE.
  UNTIL DONE {
    SET ACC TO SHIP:MAXTHRUST / SHIP:MASS.
    IF ACC > 0 {
      SET TSET TO MIN(N:DELTAV:MAG / ACC, 1).
    }
    IF VDOT(DV0, N:DELTAV) < 0 {
      SET TSET TO 0.
      SET DONE TO TRUE.
    }
    IF N:DELTAV:MAG < 0.1 {
      WAIT UNTIL VDOT(DV0, N:DELTAV) < 0.5.
      SET TSET TO 0.
      SET DONE TO TRUE.
    }
    WAIT 0.05.
  }
  LOCK THROTTLE TO 0.
  REMOVE N.
}
