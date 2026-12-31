// Pure helpers for the explorer, kept free of DOM access so they are unit-tested.

/** Case-insensitive match of every whitespace-separated word in `query`. */
export function matches(entry: string, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const text = entry.toLowerCase();
  return words.every((w) => text.includes(w));
}

/** Filter each named list by `query`, keeping list order and dropping nothing else. */
export function filterLists(lists: Record<string, string[]>, query: string): Record<string, string[]> {
  return Object.fromEntries(Object.entries(lists).map(([name, items]) => [name, items.filter((i) => matches(i, query))]));
}

/** Total entries across lists. */
export function total(lists: Record<string, string[]>): number {
  return Object.values(lists).reduce((n, l) => n + l.length, 0);
}

/** Length in Unicode code points, the unit the API's size limits use. */
export function charCount(text: string): number {
  return [...text].length;
}

/** Keep existing deep links and use the playground as the public landing page. */
export type Page = "playground" | "permissions" | "receipts";

export function routeFromHash(hash: string): Page {
  const route = hash.replace(/^#\/?/, "").split(/[/?]/)[0];
  if (route === "receipts" || route === "permissions") return route;
  return !route || route === "playground" || route === "main" ? "playground" : "permissions";
}
