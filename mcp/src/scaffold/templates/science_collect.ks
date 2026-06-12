// science_collect.ks - run every science experiment and (optionally) keep the data on each part
// `keep_data` true = leaves data in source experiment (sample-return ready).

LOCAL KEEP_DATA IS {{keep_data}}.

CLEARSCREEN.
PRINT "Collecting science from all experiments (keep=" + KEEP_DATA + ")".

LOCAL SCIENCE_PARTS IS LIST().
LIST PARTS IN SCIENCE_PARTS.

LOCAL RAN IS 0.
LOCAL FAIL IS 0.

FOR P IN SCIENCE_PARTS {
  LOCAL HANDLED IS FALSE.
  LOCAL MS IS P:MODULES.
  FOR MNAME IN MS {
    IF NOT HANDLED {
      LOCAL M IS P:GETMODULE(MNAME).
      // ModuleScienceExperiment exposes DEPLOY/RESET via action invocations.
      IF M:HASEVENT("deploy") {
        PRINT "  " + P:NAME + " <- " + MNAME.
        M:DOEVENT("deploy").
        WAIT 2.
        SET RAN TO RAN + 1.
        SET HANDLED TO TRUE.
        IF NOT KEEP_DATA AND M:HASEVENT("reset") {
          M:DOEVENT("reset").
        }
      }
    }
  }
  IF NOT HANDLED { SET FAIL TO FAIL + 1. }
}

PRINT "Done: " + RAN + " experiments triggered (" + FAIL + " parts had no DEPLOY event)".
