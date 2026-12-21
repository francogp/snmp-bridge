/**
 * Ambient declaration for Node.js 26 native Temporal.Now API.
 */
declare namespace Temporal {
  interface InstantLike {
    readonly epochMilliseconds: number;
  }
  const Now: {
    instant(): InstantLike;
  };
}
