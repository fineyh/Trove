// The page a phone opens (ADR-069). Served by the desktop app over HTTP, so
// there is no Tauri here: don't import `ipc/client` or the desktop stores.
import React from "react";
import ReactDOM from "react-dom/client";
import { MobileApp } from "./MobileApp";
import { startTheme } from "./theme";
import "../styles.css";
import "./mobile.css";

startTheme();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <MobileApp />
  </React.StrictMode>,
);
