/** The whole way down the page, in the units that the scenes are placed in. */
export const WAY = 140;

/** How far down the page a place is, from 0 to 1. */
export const at = (unit: number): number => unit / WAY;
