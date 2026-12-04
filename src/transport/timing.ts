export const EPSILON = 1e-9;

/**
 * Grace at the top of a quantize slot, in beats. A player aiming at the beat is
 * usually a few milliseconds late, and making them wait a whole bar for that
 * is the wrong answer: inside this window the loop starts immediately,
 * anchored on the boundary they were going for.
 *
 * Deliberately not scaled by the quantize grid: this is a human reflex margin,
 * so it is the same whether the pad is quantized to the beat or the bar.
 */
export const LATE_SNAP_BEATS = 0.15;

/**
 * How late a queued loop's first hit may be dragged into the window before we
 * give up on it. The lateness being corrected is the scheduler's horizon lead
 * (a lookahead of about 0.1 s), so anything near this bound is already a
 * throttled tab catching up, and replaying a boundary from then is history, not
 * slop.
 */
export const MAX_LAUNCH_LATENESS = 2;
