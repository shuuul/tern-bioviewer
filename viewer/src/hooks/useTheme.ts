import { useEffect, useState } from "react";
import { editorTheme, onEditorThemeChange } from "../services/theme";

export function useTheme() {
  const [theme, setTheme] = useState(editorTheme);
  useEffect(() => onEditorThemeChange(setTheme), []);
  return theme;
}
