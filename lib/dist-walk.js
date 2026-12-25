import fs from "node:fs";
import path from "node:path";

const cache = new Map();

export function walkDistFiles(distDir, { useCache = true } = {}) {
  const key = path.resolve(distDir);
  if (useCache && cache.has(key)) return cache.get(key);
  const out = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === "node_modules") continue;
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.(m?js|cjs)$/.test(ent.name)) out.push(p);
    }
  }
  walk(key);
  if (useCache) cache.set(key, out);
  return out;
}

export function clearDistWalkCache() {
  cache.clear();
}
