"use strict";

// Host-side composition for FOREX ENGINE PRO. This module is intentionally not
// imported by the production server automatically; the operator must mount it.
const fs = require("node:fs/promises");
const path = require("node:path");
const { createForexEngineReader } = require("./forex-engine-reader");
const { createProjectReader, PROJECT_AREAS } = require("./project-reader");

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function createSafeFilesystemProjectReader({ rootDir }) {
  if (!rootDir) throw new Error("project_root_required");
  let rootPromise;
  const readFile = async (relativePath) => {
    if (!Object.values(PROJECT_AREAS).flat().includes(relativePath)) throw new Error("project_path_not_allowlisted");
    if (!rootPromise) rootPromise = fs.realpath(rootDir);
    const root = await rootPromise;
    const candidate = path.resolve(root, relativePath);
    if (!isWithin(root, candidate)) throw new Error("project_path_outside_root");
    let stat;
    try { stat = await fs.lstat(candidate); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("project_file_type_rejected");
    const actual = await fs.realpath(candidate);
    if (!isWithin(root, actual)) throw new Error("project_path_outside_root");
    return fs.readFile(actual);
  };
  return createProjectReader({ readFile });
}

async function createForexAICoreHost({ db, projectRoot, policy = {} }) {
  if (!db || typeof db.all !== "function" || typeof db.exec !== "function") throw new Error("host_database_adapter_required");
  if (!projectRoot) throw new Error("project_root_required");
  const engineReader = createForexEngineReader(db);
  const projectReader = createSafeFilesystemProjectReader({ rootDir: projectRoot });
  const { createAICore } = require("../index");
  return createAICore({ db, policy, engineReader, projectReader });
}

function mountForexAICore(app, aiCore, { prefix = "/api/ai-core" } = {}) {
  if (!app || typeof app.use !== "function") throw new Error("express_app_required");
  if (!aiCore || typeof aiCore.createRouter !== "function") throw new Error("ai_core_instance_required");
  app.use(prefix, aiCore.createRouter());
  return { mounted: true, prefix, mode: "authenticated_agent_control_plane", tradingAuthority: "central_live_runtime" };
}

module.exports = { createForexAICoreHost, createSafeFilesystemProjectReader, mountForexAICore };
