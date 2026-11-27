/**
 * Shu izolyatsiyada yaqinda ko'rilgan `update_id` lar (FIFO, KV siz — bepul). Telegram sekin javobdan keyin
 * update ni qayta yuborsa, ikkinchi nusxa ishlanmaydi. Izolyatsiyalararo himoya — forwarder dagi `seen:` kaliti.
 */
const SEEN_UPDATES_MAX = 1000;
const seenUpdates = new Set<number>();

/** `true` — update yangi (va belgilandi); `false` — dublikat. */
export function markUpdateSeen(updateId: number): boolean {
  if (seenUpdates.has(updateId)) return false;
  seenUpdates.add(updateId);
  if (seenUpdates.size > SEEN_UPDATES_MAX) {
    const oldest = seenUpdates.values().next().value;
    if (oldest !== undefined) seenUpdates.delete(oldest);
  }
  return true;
}
