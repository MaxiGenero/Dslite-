import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
// Design System local (../design-system): tokens + estilos globales.
import "@ds/tokens/tokens.css";
import "@ds/styles/global.css";
import App from "./App";
import "./App.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
