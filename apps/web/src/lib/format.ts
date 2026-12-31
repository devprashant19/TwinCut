/** The same on the server and in every browser, whatever language it is set to. */
export const count = (n: number): string => n.toLocaleString("en-US");

export const seconds = (ms: number, digits = 1): string => `${(ms / 1000).toFixed(digits)} s`;

/** The number that GitHub gave a run. */
export const runNumber = (url: string): string => url.slice(url.lastIndexOf("/") + 1);
