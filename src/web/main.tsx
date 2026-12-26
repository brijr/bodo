import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { NeverBlank } from "./components/NeverBlank";

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <NeverBlank>
      <App />
    </NeverBlank>
  );
}

if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}
