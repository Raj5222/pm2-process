#!/usr/bin/env node
import chalk from "chalk";
import Table from "cli-table3";
import fs from "fs";
import { exit } from "process";

// =============================
// ServicePath Resolver
// =============================
class ServicePathResolver {
  static cache = null;
  static filePath = "/etc/nginx/sites-available/default";

  constructor() {
    if (!ServicePathResolver.cache) {
      ServicePathResolver.cache = ServicePathResolver.buildMapping();
    }
  }

  static buildMapping() {
    if (!fs.existsSync(this.filePath)) {
      console.error(chalk.red(`💥 Nginx config file not found at ${this.filePath}`));
      exit(1);
    }

    const text = fs.readFileSync(this.filePath, "utf8");
    const servicePathMap = {};

    // 1. Single-List Format (map $http_servicepath $backend_port { <path> <port>; # <Name> })
    const singleMapRegex = /map\s+\$(?:service_id|http_servicepath)\s+\$(?:backend_port|port)\s*\{([^}]+)\}/;
    const singleMatch = text.match(singleMapRegex);
    if (singleMatch) {
      const lines = singleMatch[1].split("\n");
      for (let line of lines) {
        line = line.trim();
        if (!line || line.startsWith("#")) continue;

        const m = line.match(/^(\S+)\s+(\d+);(?:\s*#\s*(.+))?/);
        if (m) {
          const servicePath = m[1];
          const port = m[2];
          const name = (m[3] || `Port-${port}`).trim();

          if (!servicePathMap[name]) {
            servicePathMap[name] = {
              paths: [],
              port: port
            };
          }
          servicePathMap[name].paths.push(servicePath);
        }
      }

      if (Object.keys(servicePathMap).length > 0) {
        return servicePathMap;
      }
    }

    // 2. Dual-List Format Fallback (upstream blocks + map $pool)
    const upstreamMap = {};
    const upstreamRegex = /upstream\s+([a-zA-Z0-9_]+)\s*\{[\s\S]*?server\s+[^:]+:(\d+)[^;]*;[\s\S]*?\}/g;
    let match;
    while ((match = upstreamRegex.exec(text)) !== null) {
      const name = match[1];
      const port = match[2];
      upstreamMap[name] = port;
    }

    const mapRegex = /map\s+\$(?:service_id|http_servicepath)\s+\$pool\s*\{([^}]+)\}/;
    const mapMatch = text.match(mapRegex);
    
    if (mapMatch) {
      const lines = mapMatch[1].split("\n");
      for (let line of lines) {
        line = line.trim();
        if (!line || line.startsWith("#")) continue;

        const m = line.match(/^(\S+)\s+"?(\w+)"?;/);
        if (m) {
          const servicePath = m[1];
          const name = m[2];
          
          if (!servicePathMap[name]) {
            servicePathMap[name] = {
              paths: [],
              port: upstreamMap[name] || "Unknown"
            };
          }
          servicePathMap[name].paths.push(servicePath);
        }
      }
    }

    return servicePathMap;
  }

  getAllServicePathsWithName() {
    return ServicePathResolver.cache;
  }
}

// =============================
// Render Service Path Table
// =============================
function renderServicePathTable() {
  const resolver = new ServicePathResolver();
  let all_List = resolver.getAllServicePathsWithName();
  let filterArg = process.argv[2] || null;

  if (filterArg) {
    try {
      const parsed = JSON.parse(filterArg);
      filterArg = Array.isArray(parsed) ? parsed.map(String) : [String(parsed)];
    } catch {
      filterArg = filterArg.split(",").map((s) => s.trim());
    }

    // Filter logic updated to handle the new nested object structure { paths: [], port: "" }
    all_List = Object.fromEntries(
      Object.entries(all_List)
        .map(([name, data]) => [
          name,
          {
            ...data,
            paths: data.paths.filter((v) =>
              filterArg.some(
                (f) =>
                  v?.toLowerCase() === f?.toLowerCase() ||
                  name?.toLowerCase().includes(f?.toLowerCase()) ||
                  data.port?.toString() === f?.toLowerCase()
              )
            ),
          },
        ])
        .filter(([_, data]) => data.paths.length > 0)
    );
  }

  if (!(all_List && Object.entries(all_List).length)) {
    console.error(`💥 ${filterArg || ""} <= Service Not Found ❌ `);
    exit();
  }

  const table = new Table({
    head: [
      chalk.bold("Service Name"),
      chalk.bold("Service Path"),
      chalk.bold("Port")
    ],
    style: { head: ["cyan"], border: ["grey"] },
  });

  for (const [name, data] of Object.entries(all_List)) {
    table.push([
      chalk.yellow(name),
      chalk.green(data.paths.join(", ")),
      chalk.magenta(data.port)
    ]);
  }

  console.log(chalk.cyan.bold("\n📊 Service Path List\n"));
  return table.toString();
}

// =============================
// Main
// =============================
console.log(renderServicePathTable());
