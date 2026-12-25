import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import App from "./App";
import { readStoredDemoMode, writeStoredDemoMode } from "./app/appConfig";
import { loadDemoFixtures } from "./demoRuntime";
import { applyStandaloneViewport } from "./standaloneViewport";

applyStandaloneViewport();

function render() {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>
  );
}

if (readStoredDemoMode()) {
  // Without the fixtures a demo first render throws, so fall back to the ordinary sign-in check.
  void loadDemoFixtures().catch(() => writeStoredDemoMode(false)).then(render);
} else {
  render();
}
