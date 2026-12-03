// Measure the browser-to-panel path, which can be slower than Kasm's own
// server-side network estimate when a reverse proxy sits between them.
export function createNetworkQuality() {
  let constrained = false;
  let slow = 0;
  let fast = 0;
  let since = 0;
  return {
    sample(elapsedMs: number, now: number): boolean {
      if (elapsedMs >= 1200) {
        slow++;
        fast = 0;
      } else if (elapsedMs <= 600) {
        fast++;
        slow = 0;
      } else {
        slow = 0;
        fast = 0;
      }
      if (!constrained && slow >= 2) {
        constrained = true;
        since = now;
        slow = 0;
      } else if (constrained && fast >= 6 && now - since >= 45000) {
        constrained = false;
        fast = 0;
      }
      return constrained;
    },
  };
}
