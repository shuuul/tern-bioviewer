/**
 * URL query parameters injected by the Tern host/window plugin:
 * - `token`: authenticates /file* and /api/* requests.
 * - `viewer`: identifies this Browser Block's workspace viewer queue when
 *   connected to the shared per-host workspace server.
 */
const params = new URLSearchParams(location.search);
export const TOKEN = params.get("token") ?? "";
export const VIEWER_ID = params.get("viewer") ?? "";

export function apiUrl(path: string): string {
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}token=${encodeURIComponent(TOKEN)}`;
}

export function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetch(apiUrl(path), init);
}
