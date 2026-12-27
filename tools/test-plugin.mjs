import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const mod = await import("../lib/index.js");
const tools = new Map();
const ctx = { tools: { register(d){ tools.set(d.name, d); } }, on(){} };
mod.apply(ctx, { port: 8798, dataDir: fs.mkdtempSync(path.join(os.tmpdir(),"pb-plugin-")) });
await new Promise(r=>setTimeout(r,300));
console.log("tools:", [...tools.keys()].join(", "));
const status = await tools.get("browser_bridge_status").execute({});
console.log("status ->", status.text.split("\n").slice(0,3).join(" | "));
const latest = await tools.get("browser_page_latest").execute({});
console.log("latest ->", latest.text);
const start = await tools.get("browser_task_start").execute({ goal: "x" });
console.log("start ->", start.text);
process.exit(0);

