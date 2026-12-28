const MAX_ITEMS = 5;

/** Joins the first items for a log message and counts the others. */
export function summarize(items: string[]): string {
  const shown = items.slice(0, MAX_ITEMS).join(', ');
  const hidden = items.length - MAX_ITEMS;
  return hidden > 0 ? `${shown} and ${hidden} more` : shown;
}
