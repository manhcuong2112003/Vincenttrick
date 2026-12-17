// Sync ?v=YYYYMMDDx across all 6 .module/.conf files and worker.js MODULE_VERSION in 1 command
// Usage: node bump_version.mjs 20261217a
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const nextVer = (process.argv[2] || "").trim();
if (!/^\d{8}[a-z]?$/i.test(nextVer)) {
    console.error("Usage: node bump_version.mjs <YYYYMMDDx>  (e.g. 20261217a)");
    process.exit(1);
}

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const MODULE_FILES = [
    "locket.module",
    "locket_beta.module",
    "combo.module",
    "soundcloud.module",
    "vincent.conf",
    "vincent_combo.conf"
];

for (const file of MODULE_FILES) {
    const full = path.join(ROOT, file);
    const src = fs.readFileSync(full, "utf8");
    const updated = src.replace(/\?v=\d{8}[a-z]?/gi, `?v=${nextVer}`);
    fs.writeFileSync(full, updated, "utf8");
    console.log(`Updated ${file} -> ?v=${nextVer}`);
}

const workerPath = path.join(ROOT, "worker.js");
const dd = nextVer.slice(6, 8), mm = nextVer.slice(4, 6), yyyy = nextVer.slice(0, 4);
let wSrc = fs.readFileSync(workerPath, "utf8");
wSrc = wSrc.replace(/const MODULE_VERSION = "[^"]+";/, `const MODULE_VERSION = "${nextVer}";`);
wSrc = wSrc.replace(/const MODULE_UPDATED_AT = "[^"]+";/, `const MODULE_UPDATED_AT = "${dd}/${mm}/${yyyy}";`);
fs.writeFileSync(workerPath, wSrc, "utf8");
console.log(`Updated worker.js -> MODULE_VERSION="${nextVer}" (${dd}/${mm}/${yyyy})`);
