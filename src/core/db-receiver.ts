/** Is a call's receiver database-shaped? Shared by every rule that asks. */

import { DB_RECEIVER_HINTS } from "./signals.ts";

/** Segment-aware: a short hint (`db`, `em`) must be a whole segment, a longer one may be part of it. */
export const isDbReceiver = (receiver: string): boolean =>
  receiver
    .toLowerCase()
    .split(".")
    .some((segment) =>
      [...DB_RECEIVER_HINTS].some((hint) => (hint.length < 4 ? segment === hint : segment.includes(hint))),
    );
