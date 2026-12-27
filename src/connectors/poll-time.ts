// Shows the time of a source's last poll in its status.

const FRESHNESS_WINDOW_SEC = 600;

export function toIso(ts: number | null): string | null {
  if (ts === null) return null;
  try {
    return new Date(ts * 1000).toISOString();
  } catch {
    return null;
  }
}

export function isFresh(ts: number | null): boolean {
  if (ts === null) return false;
  const nowSec = Math.floor(Date.now() / 1000);
  return nowSec - ts < FRESHNESS_WINDOW_SEC;
}
