// orbital_recovery.ks - lower periapsis into the atmosphere and ride the chutes home
// Default targets Kerbin (atmosphere top ~ 70 km).

LOCAL TARGET_PE IS {{target_periapsis_m}}.
LOCAL ARM_CHUTES IS {{arm_chutes}}.

CLEARSCREEN.
PRINT "Deorbit to periapsis " + TARGET_PE + " m".

SAS OFF.
LOCK STEERING TO RETROGRADE.

// Wait for retrograde alignment then begin throttling.
WAIT UNTIL VANG(SHIP:FACING:VECTOR, RETROGRADE:VECTOR) < 1.

LOCK THROTTLE TO 1.
UNTIL SHIP:PERIAPSIS < TARGET_PE {
  IF SHIP:PERIAPSIS < TARGET_PE + 5000 {
    LOCK THROTTLE TO 0.25.
  }
  WAIT 0.05.
}
LOCK THROTTLE TO 0.

PRINT "Deorbit burn complete; periapsis " + ROUND(SHIP:PERIAPSIS) + " m".

// Wait until atmospheric entry, then jettison engines/struts (assumed in stage list).
WAIT UNTIL SHIP:ALTITUDE < 70000.
PRINT "Atmospheric interface; staging away service module".
STAGE.

// Hold prograde for plasma-side-down; on real reentry vehicles you may want
// to point retrograde for ablative shielding instead.
LOCK STEERING TO SHIP:SRFRETROGRADE.

WAIT UNTIL SHIP:ALTITUDE < 30000.
UNLOCK STEERING.
SAS ON.

IF ARM_CHUTES {
  PRINT "Arming chutes; will deploy below 5 km".
  WAIT UNTIL SHIP:ALTITUDE < 5000.
  STAGE.
}

WAIT UNTIL SHIP:STATUS = "LANDED" OR SHIP:STATUS = "SPLASHED".
PRINT "Recovery complete: " + SHIP:STATUS + " at " + ROUND(SHIP:GEOPOSITION:LAT, 2) + ", " + ROUND(SHIP:GEOPOSITION:LNG, 2).
