// rendezvous.ks - same-orbit phasing burn to close range with TARGET to ~CLOSE_DISTANCE
// Pre-conditions: target selected, orbits already roughly coplanar.

LOCAL CLOSE_DISTANCE IS {{close_distance_m}}.

CLEARSCREEN.
PRINT "Rendezvous: closing to within " + CLOSE_DISTANCE + " m of TARGET".

IF NOT HASTARGET {
  PRINT "ABORT: select a TARGET first".
  PRINT 1 / 0.
}

// 1) Drift to the closest approach to bound the planning problem.
LOCK CLOSEST_APPROACH TO TARGET:POSITION.
LOCAL CHECK_T IS TIME:SECONDS.
LOCAL BEST_DIST IS (TARGET:POSITION - SHIP:POSITION):MAG.
LOCAL BEST_T IS CHECK_T.
FROM { LOCAL DT IS 5. } UNTIL DT > 600 STEP { SET DT TO DT + 5. } DO {
  LOCAL P_S IS POSITIONAT(SHIP, TIME:SECONDS + DT).
  LOCAL P_T IS POSITIONAT(TARGET, TIME:SECONDS + DT).
  LOCAL D IS (P_T - P_S):MAG.
  IF D < BEST_DIST {
    SET BEST_DIST TO D.
    SET BEST_T TO TIME:SECONDS + DT.
  }
}
PRINT "Closest pass in " + ROUND(BEST_T - TIME:SECONDS) + " s at " + ROUND(BEST_DIST) + " m".

// 2) If already close enough at that pass, just kill relative velocity.
IF BEST_DIST < CLOSE_DISTANCE * 4 {
  PRINT "Approach acceptable; matching speeds at closest pass".
  WARPTO(BEST_T - 30).
  WAIT UNTIL TIME:SECONDS > BEST_T - 30.

  LOCK STEERING TO -(TARGET:VELOCITY:ORBIT - SHIP:VELOCITY:ORBIT).
  WAIT UNTIL VANG(SHIP:FACING:VECTOR, -(TARGET:VELOCITY:ORBIT - SHIP:VELOCITY:ORBIT)) < 1.

  LOCK THROTTLE TO 0.5.
  UNTIL (TARGET:VELOCITY:ORBIT - SHIP:VELOCITY:ORBIT):MAG < 1 {
    WAIT 0.05.
  }
  LOCK THROTTLE TO 0.
} ELSE {
  // 3) Otherwise plant a phasing node: small prograde nudge to alter our
  //    period, then re-evaluate on the next iteration of this script.
  LOCAL PHASE_DV IS 5.
  IF SHIP:OBT:PERIOD > TARGET:OBT:PERIOD { SET PHASE_DV TO -5. }
  ADD NODE(TIME:SECONDS + 60, 0, 0, PHASE_DV).
  PRINT "Plant " + ROUND(PHASE_DV, 1) + " m/s phasing node; execute then rerun".
}

UNLOCK STEERING.
UNLOCK THROTTLE.
PRINT "Rendezvous step complete: distance " + ROUND((TARGET:POSITION - SHIP:POSITION):MAG) + " m".
