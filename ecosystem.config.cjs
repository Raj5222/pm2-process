const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const BASE_DIR = __dirname;

const INCLUDE_FRONTEND = process.argv.includes("true");

const pm2Command = process.argv.slice(2).find((arg) => !arg.startsWith("-"));
const NON_START_COMMANDS = new Set([
  "restart",
  "reload",
  "stop",
  "delete",
  "gracefulReload",
]);

// On plain `pm2 start ecosystem.config.cjs`, only include services not already in PM2
const ONLY_NEW =
  !NON_START_COMMANDS.has(pm2Command) &&
  !process.argv.includes("--only") &&
  process.env.PM2_SYNC_ALL !== "true";

const IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  ".vscode",
  "common",
  "logs",
]);

const DEFAULT_CONFIG = {
  instances: 1,
  exec_mode: "cluster",
  autorestart: true,
  watch: false,
  max_memory_restart: "500M",
  time: true,
  env: {
    NODE_ENV: "production",
  },
};

// Keep your service-specific configurations here.
// These override DEFAULT_CONFIG.
const SERVICE_CONFIG = {
  // Example:
  // "Terotam-Backend": {
  //   instances: 2,
  //   max_memory_restart: "1G",
  // },
};

function getExistingPm2Services() {
  try {
    const output = execFileSync("pm2", ["jlist"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });

    const startIdx = output.indexOf("[");
    const endIdx = output.lastIndexOf("]");
    if (startIdx === -1 || endIdx === -1) return new Set();

    const list = JSON.parse(output.slice(startIdx, endIdx + 1));
    return new Set(list.map((proc) => proc.name).filter(Boolean));
  } catch {
    return new Set();
  }
}

function readPackageJson(packagePath) {
  try {
    return JSON.parse(fs.readFileSync(packagePath, "utf8"));
  } catch (error) {
    console.warn(`[SKIP] Invalid package.json: ${packagePath}`);
    return null;
  }
}

function resolveEntryPoint(serviceDir, pkg) {
  const candidates = [
    pkg.main,
    "dist/index.js",
    "index.js",
    "server.js",
    "app.js",
  ].filter(Boolean);

  for (const candidate of candidates) {
    const fullPath = path.resolve(serviceDir, candidate);

    if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
      return {
        script: fullPath,
        args: [],
      };
    }
  }

  if (pkg.scripts && pkg.scripts.start) {
    return {
      script: "npm",
      args: ["start"],
    };
  }

  return null;
}

function discoverServices() {
  const directories = fs.readdirSync(BASE_DIR, {
    withFileTypes: true,
  });

  const apps = [];

  for (const dirent of directories) {
    if (!dirent.isDirectory()) continue;

    const serviceName = dirent.name;

    if (IGNORE_DIRS.has(serviceName)) continue;

    if (
      !INCLUDE_FRONTEND &&
      serviceName.toLowerCase().includes("frontend")
    ) {
      continue;
    }

    const serviceDir = path.join(BASE_DIR, serviceName);
    const packagePath = path.join(serviceDir, "package.json");

    if (!fs.existsSync(packagePath)) continue;

    const pkg = readPackageJson(packagePath);

    if (!pkg) continue;

    const entry = resolveEntryPoint(serviceDir, pkg);

    if (!entry) {
      console.warn(`[SKIP] No valid entry point: ${serviceName}`);
      continue;
    }

    const serviceConfig = SERVICE_CONFIG[serviceName] || {};

    apps.push({
      name: serviceName,
      cwd: serviceDir,
      script: entry.script,
      args: entry.args,

      ...DEFAULT_CONFIG,
      ...serviceConfig,

      env: {
        ...DEFAULT_CONFIG.env,
        ...(serviceConfig.env || {}),
      },
    });
  }

  return apps;
}

const allApps = discoverServices();
const existingServices = ONLY_NEW ? getExistingPm2Services() : new Set();
const apps = ONLY_NEW
  ? allApps.filter((app) => !existingServices.has(app.name))
  : allApps;

console.log("--------------------------------------");
console.log(`Discovered services: ${allApps.length}`);
if (ONLY_NEW) {
  console.log(`Already in PM2 (skipped): ${allApps.length - apps.length}`);
  console.log(`New services to add: ${apps.length}`);
  if (apps.length > 0) {
    console.log(`Adding: ${apps.map((a) => a.name).join(", ")}`);
  }
}
console.log(`Execution mode: cluster`);
console.log(`Frontend included: ${INCLUDE_FRONTEND}`);
console.log("--------------------------------------");

module.exports = {
  apps,
};
