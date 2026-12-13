// Si falta web/dist (ej. import en Glitch o clon limpio), lo compila.
// En Docker/Render el dist ya viene construido y este chequeo no hace nada.
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const distIndex = path.join(root, "web", "dist", "index.html");

if (existsSync(distIndex)) process.exit(0);

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
console.log(">> web/dist no encontrado: compilando el front...");
if (!existsSync(path.join(root, "web", "node_modules"))) {
  execSync(`${npm} --prefix web install`, { cwd: root, stdio: "inherit" });
}
execSync(`${npm} --prefix web run build`, { cwd: root, stdio: "inherit" });
console.log(">> Front compilado en web/dist.");
