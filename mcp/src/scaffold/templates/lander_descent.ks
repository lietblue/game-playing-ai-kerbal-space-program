// lander_descent.ks - vacuum/low-atmosphere lander
// Two phases: high-velocity kill phase, then slow hover-descent to touchdown.

LOCAL HOVER_ALT IS {{hover_alt}}.
LOCAL TOUCHDOWN_SPEED IS {{touchdown_speed}}.

CLEARSCREEN.
PRINT "Lander descent: hover at " + HOVER_ALT + " m, touchdown <= " + TOUCHDOWN_SPEED + " m/s".

SAS OFF.
GEAR ON.
LOCK STEERING TO SHIP:SRFRETROGRADE.

// Phase 1: kill horizontal velocity until ground-relative speed is mostly vertical.
LOCK THROTTLE TO 1.
UNTIL SHIP:GROUNDSPEED < 5 OR ALT:RADAR < HOVER_ALT * 2 {
  WAIT 0.05.
}

// Phase 2: switch to a hover loop. Aim straight up; modulate throttle so
// vertical speed converges to a target descent rate.
LOCK STEERING TO UP.
LOCAL TARGET_VS IS -TOUCHDOWN_SPEED.

UNTIL ALT:RADAR < 0.5 OR SHIP:VERTICALSPEED > -0.1 {
  // Smooth the descent rate from "fall fast" up high to "kiss the ground" low.
  IF ALT:RADAR > HOVER_ALT { SET TARGET_VS TO -10. }
  ELSE IF ALT:RADAR > 5 { SET TARGET_VS TO -3. }
  ELSE { SET TARGET_VS TO -TOUCHDOWN_SPEED. }

  // Throttle = (gravity term + correction) / (max accel). Bounded to [0,1].
  LOCAL G IS BODY:MU / (BODY:RADIUS + SHIP:ALTITUDE)^2.
  LOCAL MAX_A IS SHIP:MAXTHRUST / SHIP:MASS.
  LOCAL DESIRED_A IS G + (TARGET_VS - SHIP:VERTICALSPEED) * 1.0.
  LOCK THROTTLE TO MIN(1, MAX(0, DESIRED_A / MAX(0.01, MAX_A))).

  WAIT 0.05.
}

LOCK THROTTLE TO 0.
UNLOCK STEERING.
SAS ON.

PRINT "Touchdown: " + SHIP:STATUS + " at vs=" + ROUND(SHIP:VERTICALSPEED, 2) + " m/s".
