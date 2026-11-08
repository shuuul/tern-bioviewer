export type EditorTheme = "light" | "dark";

/**
 * The viewer follows Tern's theme. Tern puts the page's `dark` flag in the
 * URL when it opens it (?theme=dark); a system fallback covers opening the
 * URL by hand.
 */
export function editorTheme(): EditorTheme {
  const param = new URLSearchParams(location.search).get("theme");
  if (param === "light" || param === "dark") return param;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/** Calls `listener` on theme changes; returns the unsubscribe function. */
export function onEditorThemeChange(listener: (theme: EditorTheme) => void): () => void {
  const media = window.matchMedia?.("(prefers-color-scheme: dark)");
  const onChange = () => listener(editorTheme());
  media?.addEventListener("change", onChange);
  return () => media?.removeEventListener("change", onChange);
}
