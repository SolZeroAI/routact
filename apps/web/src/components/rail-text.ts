// The Router page's rail speaks in three kinds of text, so its sections read as one column: a small
// grey heading per section, body lines at the page's text size, and a grey count or action at the
// right of a line.

/** A section's name, such as "Past 7 days". */
export const RAIL_HEADING = "text-xs font-normal text-muted-foreground";

/** A line under the heading: what it says on the left, a count or an action on the right. */
export const RAIL_LINE = "flex min-w-0 items-baseline justify-between gap-3 text-sm";

/** The count at the right of a line. */
export const RAIL_ASIDE = "shrink-0 text-muted-foreground tabular-nums";
