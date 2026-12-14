// The page a phone opens (ADR-069). Served by the desktop app over HTTP, so
// there is no Tauri here: don't import `ipc/client` or the desktop stores.
import React from "react";
import ReactDOM from "react-dom/client";
import { MobileApp } from "./MobileApp";
import "../styles.css";

const dark = window.matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () => document.documentElement.classList.toggle("dark", dark.matches);
applyTheme();
dark.addEventListener("change", applyTheme);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <MobileApp />
  </React.StrictMode>,
);
