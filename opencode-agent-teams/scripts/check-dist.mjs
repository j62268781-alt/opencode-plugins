// Fail the build if any emitted file still imports a .ts path (tsc misses some dynamic imports).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
const bad = [];
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (p.endsWith(".js") && /import\("\.\/[^"]+\.ts"\)/.test(readFileSync(p, "utf8"))) bad.push(p);
  }
};
walk(new URL("../dist", import.meta.url).pathname);
if (bad.length) { console.error("dist still imports .ts paths:", bad); process.exit(1); }
console.log("dist check OK: no .ts dynamic imports");
