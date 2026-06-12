/**
 * Client-side completion sentinel for kOS attached-mode statements.
 *
 * Why this exists:
 *   kOS's interpreter (`kOS\src\kOS\Screen\Interpreter.cs`) does NOT print any
 *   prompt string after a command finishes. The "Proceed." line we sometimes
 *   see is the boot banner from `kOS.Safe\Execution\CPU.cs:152`, printed
 *   exactly once when an interpreter context is (re)created. Once attached,
 *   command completion is signalled only by `IsWaitingForCommand()` flipping
 *   true on the C# side - there is no on-screen marker we can scrape.
 *
 * The fix: every time we send a statement and need to know it finished, we
 * splice a tiny `PRINT <sentinel-expression>.` after it. As soon as kOS
 * finishes the previous statement(s) and processes our PRINT, the sentinel
 * literal appears on its own line and we know we're done.
 *
 * IMPORTANT: kOS echoes every byte we type back to the screen. So a naive
 * sentinel like `PRINT "::__KMCP_OK__::".` would put the literal
 * `::__KMCP_OK__::` on the screen as part of the *echo* of our sentinel
 * statement - waitFor would match instantly, BEFORE the user's previous
 * statement actually executes. To keep the echo and the output distinct we
 * compose the literal at kOS runtime via `CHAR(...)` calls. The echo of the
 * sentinel statement contains `CHAR(58)+CHAR(58)+...`; only the executed
 * PRINT writes the literal `::__KMCP_OK__::` to its own line.
 *
 * To be doubly safe we anchor the regex to a full screen line - the
 * `PRINT CHAR(...)... .` echo never matches because it starts with `PRINT`.
 *
 * Sentinel design:
 *   - Wrapped in `::` x2 + `__` x2 to avoid collisions with normal output.
 *   - Built from CHAR(58)/CHAR(95) at runtime so echo != output.
 *   - Anchored to its own line (multiline `^...$`) so screen wrap can't
 *     accidentally chop a long line into a false match.
 */

/** The literal kerboscript prints to mark completion (output, not source). */
export const KMCP_SENTINEL = "::__KMCP_OK__::";

/**
 * Regex source matching the sentinel ON ITS OWN LINE. Use with the
 * multiline flag (`m`) so `^` / `$` anchor to line boundaries inside the
 * captured screen text. The kerboscript echo cannot match because it
 * begins with `PRINT CHAR(...`.
 */
export const KMCP_SENTINEL_PATTERN = "^::__KMCP_OK__::\\s*$";

/**
 * Build the kerboscript fragment we append after a statement to make kOS
 * print the sentinel. The literal `::__KMCP_OK__::` is constructed at kOS
 * runtime via CHAR() so the *echo* of this statement does not contain the
 * pattern we wait on - only the actual PRINT output does.
 *
 *   58 = ':',  95 = '_'
 */
export function sentinelStatement(): string {
  const colonColon = "CHAR(58)+CHAR(58)";
  const underUnder = "CHAR(95)+CHAR(95)";
  return `PRINT ${colonColon}+${underUnder}+"KMCP_OK"+${underUnder}+${colonColon}.`;
}
