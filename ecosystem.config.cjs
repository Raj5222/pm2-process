"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const BASE_DIR = __dirname;
const INCLUDE_FRONTEND = process.argv.indexOf("true") !== -1;
const PM2_COMMAND = getPm2Command(process.argv.slice(2));

const DEFAULT_CONFIG = Object.freeze({
  // Worker concurrency and execution mode
  instances: 1, // Number of cluster workers per service (increase for higher CPU throughput)
  exec_mode: "cluster", // Run via Node's cluster module so workers share ports
  interpreter: "node", // Force Node.js runtime; prevents shell/bash fallback
  autorestart: true, // Automatically restart workers that exit or crash
  watch: false, // Disable file watching in production to avoid unnecessary restarts
  force: true, // Overwrite stale PM2 process definitions when starting from config

  // Memory limits and V8 heap tuning
  max_memory_restart: "600M", // Soft RSS threshold that triggers a worker restart
  node_args: Object.freeze([
    "--max-old-space-size=384", // Cap V8 old-generation heap (MB) to control RAM usage
    "--max-semi-space-size=8", // Cap V8 young-generation semi-space (MB)
  ]),

  // Crash loop protection and backoff
  min_uptime: "30s", // Minimum time a worker must stay up to count as a healthy start
  max_restarts: 15, // Max consecutive unstable restarts before PM2 stops retrying
  exp_backoff_restart_delay: 2000, // Base delay (ms) for exponential restart backoff

  // Startup, shutdown, and process tree cleanup
  listen_timeout: 20000, // Time (ms) PM2 waits for app readiness/listen before timing out
  kill_timeout: 20000, // Grace period (ms) before force-killing a stopping process
  treekill: true, // Kill child processes spawned by the app on stop/restart

  // Worker metadata and stack traces
  instance_var: "NODE_APP_INSTANCE", // Env var exposing the worker index (0, 1, ...)
  source_map_support: true, // Map transpiled JS stack traces back to source maps

  // Log aggregation and timestamps
  merge_logs: true, // Combine logs from all cluster workers into one log stream
  time: true, // Prefix log lines with timestamps
  log_date_format: "YYYY-MM-DDTHH:mm:ss.SSS+05:30", // Timestamp format in IST (+05:30)

  // Runtime environment variables
  env: Object.freeze({
    NODE_ENV: "production", // Enforce production runtime mode by default
  }),
});

const NON_START_COMMANDS = new Set([
  "restart",
  "reload",
  "stop",
  "delete",
  "gracefulReload",
]);

const ONLY_NEW =
  !NON_START_COMMANDS.has(PM2_COMMAND) &&
  process.argv.indexOf("--only") === -1 &&
  process.env.PM2_SYNC_ALL !== "true";

const IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  ".vscode",
  "common",
  "logs",
]);

const ENTRY_CANDIDATES = Object.freeze([
  "dist/index.js",
  "dist/src/index.js",
  "index.js",
  "server.js",
  "app.js",
]);

// Service-specific overrides (exec_mode and interpreter stay locked to cluster/node).
// Example:
// "Terotam-Backend": {
//   cwd: "/home/terotam/TerotamMicro/Terotam-Backend",
//   script: "dist/index.js",
//   instances: 2,
//   max_memory_restart: "1G",
// },
const SERVICE_CONFIG = {};

let cachedExistingServices = null;

function getPm2Command(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.charCodeAt(0) !== 45) {
      return arg;
    }
  }
  return "";
}

function getExistingPm2Services() {
  if (cachedExistingServices !== null) {
    return cachedExistingServices;
  }

  const names = new Set();
  try {
    const output = execFileSync("pm2", ["jlist"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });

    const startIdx = output.indexOf("[");
    const endIdx = output.lastIndexOf("]");
    if (startIdx !== -1 && endIdx !== -1) {
      const list = JSON.parse(output.slice(startIdx, endIdx + 1));
      for (let i = 0; i < list.length; i += 1) {
        const proc = list[i];
        if (proc && typeof proc.name === "string" && proc.name.length > 0) {
          names.add(proc.name);
        }
      }
    }
  } catch {
    // Ignore when PM2 daemon is not running yet
  }

  cachedExistingServices = names;
  return names;
}

function getFileStat(filePath) {
  try {
    return fs.statSync(filePath, { throwIfNoEntry: false }) || null;
  } catch {
    return null;
  }
}

function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    console.warn(`[SKIP] Invalid JSON: ${filePath}`);
    return null;
  }
}

function isInsideDirectory(filePath, baseDir) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedFile = path.resolve(filePath);
  const prefix =
    resolvedBase.charCodeAt(resolvedBase.length - 1) === path.sep.charCodeAt(0)
      ? resolvedBase
      : resolvedBase + path.sep;
  return resolvedFile.indexOf(prefix) === 0;
}

function isJsEntryFile(filePath, serviceDir) {
  if (path.extname(filePath) !== ".js" || !isInsideDirectory(filePath, serviceDir)) {
    return false;
  }
  const stat = getFileStat(filePath);
  return stat !== null && stat.isFile();
}

function resolveEntryPoint(serviceDir, pkg) {
  for (let i = 0; i < ENTRY_CANDIDATES.length; i += 1) {
    const candidatePath = path.resolve(serviceDir, ENTRY_CANDIDATES[i]);
    if (isJsEntryFile(candidatePath, serviceDir)) {
      return candidatePath;
    }
  }

  if (pkg && typeof pkg.main === "string" && pkg.main.length > 0) {
    const mainPath = path.resolve(serviceDir, pkg.main);
    if (isJsEntryFile(mainPath, serviceDir)) {
      return mainPath;
    }
  }

  return null;
}

function toRelativeScript(workingDir, scriptPath) {
  const relativePath = path.relative(workingDir, scriptPath);
  if (relativePath.length === 0) {
    return scriptPath;
  }
  return relativePath.charCodeAt(0) === 46 ? relativePath : `./${relativePath}`;
}

function cloneStringArray(source) {
  const copy = [];
  for (let i = 0; i < source.length; i += 1) {
    copy.push(source[i]);
  }
  return copy;
}

function mergeEnv(baseEnv, overrideEnv) {
  const merged = {};
  const baseKeys = Object.keys(baseEnv);
  for (let i = 0; i < baseKeys.length; i += 1) {
    const key = baseKeys[i];
    merged[key] = baseEnv[key];
  }

  if (overrideEnv && typeof overrideEnv === "object") {
    const overrideKeys = Object.keys(overrideEnv);
    for (let i = 0; i < overrideKeys.length; i += 1) {
      const key = overrideKeys[i];
      merged[key] = overrideEnv[key];
    }
  }

  merged.NODE_ENV = "production";
  return merged;
}

function pickProp(override, key, fallback) {
  return override[key] !== undefined ? override[key] : fallback;
}

function resolveWorkingDir(serviceDir, overrideCwd) {
  if (typeof overrideCwd === "string" && overrideCwd.length > 0) {
    return path.resolve(serviceDir, overrideCwd);
  }
  return path.resolve(serviceDir);
}

function resolveScriptPath(serviceDir, pkg, overrideScript) {
  if (typeof overrideScript === "string" && overrideScript.length > 0) {
    const customPath = path.resolve(serviceDir, overrideScript);
    if (isJsEntryFile(customPath, serviceDir)) {
      return customPath;
    }
  }
  return resolveEntryPoint(serviceDir, pkg);
}

function buildAppConfig(serviceName, serviceDir, pkg) {
  const override = SERVICE_CONFIG[serviceName] || {};
  const workingDir = resolveWorkingDir(serviceDir, override.cwd);
  const absoluteScript = resolveScriptPath(serviceDir, pkg, override.script);
  if (!absoluteScript) {
    return null;
  }

  // Relative script path avoids spaces in parent folder names (prevents PM2 bash rewrite)
  const relativeScript = toRelativeScript(workingDir, absoluteScript);
  if (relativeScript.indexOf(" ") !== -1) {
    console.warn(`[WARN] Script path still contains spaces: ${serviceName} (${relativeScript})`);
  }

  const rawNodeArgs = pickProp(override, "node_args", DEFAULT_CONFIG.node_args);

  return {
    name: serviceName,
    cwd: workingDir,
    script: relativeScript,
    args: [],
    instances: pickProp(override, "instances", DEFAULT_CONFIG.instances),
    exec_mode: "cluster",
    interpreter: "node",
    autorestart: pickProp(override, "autorestart", DEFAULT_CONFIG.autorestart),
    watch: false,
    force: pickProp(override, "force", DEFAULT_CONFIG.force),
    max_memory_restart: pickProp(
      override,
      "max_memory_restart",
      DEFAULT_CONFIG.max_memory_restart
    ),
    node_args: cloneStringArray(rawNodeArgs),
    min_uptime: pickProp(override, "min_uptime", DEFAULT_CONFIG.min_uptime),
    max_restarts: pickProp(override, "max_restarts", DEFAULT_CONFIG.max_restarts),
    exp_backoff_restart_delay: pickProp(
      override,
      "exp_backoff_restart_delay",
      DEFAULT_CONFIG.exp_backoff_restart_delay
    ),
    listen_timeout: pickProp(override, "listen_timeout", DEFAULT_CONFIG.listen_timeout),
    kill_timeout: pickProp(override, "kill_timeout", DEFAULT_CONFIG.kill_timeout),
    treekill: pickProp(override, "treekill", DEFAULT_CONFIG.treekill),
    instance_var: pickProp(override, "instance_var", DEFAULT_CONFIG.instance_var),
    source_map_support: pickProp(
      override,
      "source_map_support",
      DEFAULT_CONFIG.source_map_support
    ),
    merge_logs: pickProp(override, "merge_logs", DEFAULT_CONFIG.merge_logs),
    time: pickProp(override, "time", DEFAULT_CONFIG.time),
    log_date_format: pickProp(override, "log_date_format", DEFAULT_CONFIG.log_date_format),
    env: mergeEnv(DEFAULT_CONFIG.env, override.env),
  };
}

function discoverServices() {
  const entries = fs.readdirSync(BASE_DIR, { withFileTypes: true });
  const apps = [];

  for (let i = 0; i < entries.length; i += 1) {
    const dirent = entries[i];
    if (!dirent.isDirectory()) {
      continue;
    }

    const serviceName = dirent.name;
    if (IGNORE_DIRS.has(serviceName)) {
      continue;
    }

    if (!INCLUDE_FRONTEND && serviceName.toLowerCase().indexOf("frontend") !== -1) {
      continue;
    }

    const serviceDir = path.join(BASE_DIR, serviceName);
    const packagePath = path.join(serviceDir, "package.json");
    const pkgStat = getFileStat(packagePath);
    if (pkgStat === null || !pkgStat.isFile()) {
      continue;
    }

    const pkg = readJsonFile(packagePath);
    if (!pkg) {
      continue;
    }

    const appConfig = buildAppConfig(serviceName, serviceDir, pkg);
    if (!appConfig) {
      console.warn(`[SKIP] No valid .js entry point: ${serviceName}`);
      continue;
    }

    apps.push(appConfig);
  }

  return apps;
}

function selectTargetApps(allApps) {
  const existing = ONLY_NEW ? getExistingPm2Services() : null;
  const selected = [];
  const names = [];

  for (let i = 0; i < allApps.length; i += 1) {
    const app = allApps[i];
    if (!ONLY_NEW || !existing.has(app.name)) {
      selected.push(app);
      names.push(app.name);
    }
  }

  return { selected, names };
}

function logSummary(totalDiscovered, selectedApps, selectedNames) {
  console.log("--------------------------------------");
  console.log(`Discovered services: ${totalDiscovered}`);
  if (ONLY_NEW) {
    const skippedCount = totalDiscovered - selectedNames.length;
    console.log(`Already in PM2 (skipped): ${skippedCount}`);
    console.log(`New services to add: ${selectedNames.length}`);
  }
  for (let i = 0; i < selectedApps.length; i += 1) {
    const app = selectedApps[i];
    console.log(`[ADD] ${app.name} -> cwd: ${app.cwd} | script: ${app.script}`);
  }
  console.log("Execution mode: cluster");
  console.log("Environment: production");
  console.log(`Frontend included: ${INCLUDE_FRONTEND}`);
  console.log("--------------------------------------");
}

const discoveredApps = discoverServices();
const { selected: apps, names: selectedNames } = selectTargetApps(discoveredApps);
logSummary(discoveredApps.length, apps, selectedNames);

module.exports = {
  apps,
};
