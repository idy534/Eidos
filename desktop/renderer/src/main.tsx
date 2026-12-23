import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "react-diff-view/style/index.css";
import "katex/dist/katex.min.css";

import { App } from "./App";
import { applyPlatformDataset } from "./platform";
import { followInterfaceLanguage } from "./i18n";
import { applyAccentPreference, applyGlassPreference, readAccentPreference, readGlassPreference } from "./appearance";
import { applyThemePreference, readThemePreference } from "./theme";
import "./styles.css";

applyPlatformDataset();
followInterfaceLanguage(window.eidosRuntime);
applyThemePreference(readThemePreference());
applyAccentPreference(readAccentPreference());
applyGlassPreference(readGlassPreference());

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
