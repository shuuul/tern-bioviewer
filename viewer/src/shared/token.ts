/**
 * The launcher returns the server's /api/* and /file token to the block.
 * The block embeds it in the pane URL as ?token=… and every call below
 * carries it back. Pages and /assets stay open so HTML can bootstrap.
 */
export const TOKEN = new URLSearchParams(location.search).get("token") ?? "";

export function apiUrl(path: string): string {
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}token=${encodeURIComponent(TOKEN)}`;
}

export function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetch(apiUrl(path), init);
}
