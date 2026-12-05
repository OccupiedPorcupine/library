import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { AuthGate } from "./components/AuthGate";
import { installAuthRedirect } from "./lib/auth";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/ui.css";

installAuthRedirect();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AuthGate>
      <App />
    </AuthGate>
  </StrictMode>,
);

// The installed app's service worker (app shell only; see public/sw.js). Not in dev, where it
// would serve stale modules.
if ("serviceWorker" in navigator && import.meta.env.PROD) {
  addEventListener("load", () => void navigator.serviceWorker.register("/sw.js").catch(() => {}));
}
