// The user's "reduce motion" setting (macOS, Windows, iOS, Android all have one). Read each time,
// so turning it on or off applies from the next frame, without a reload.
const query =
  typeof window !== "undefined" && window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;

export function prefersReducedMotion(): boolean {
  return query?.matches ?? false;
}
