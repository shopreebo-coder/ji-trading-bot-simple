"use strict";
const crypto = require("node:crypto");

const PROJECT_AREAS = Object.freeze({
  architecture: ["package.json", "telemetry/server.js", "index.js"],
  dependencies: ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml"],
  telemetry: ["telemetry/server.js", "telemetry/index.js", "telemetry/db-adapter.js"],
  ai_core: ["ai-core/README.md", "ai-core/index.js", "ai-core/agent/tool-registry.js"]
});
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 768 * 1024;

function createProjectReader({ readFile }) {
  if (typeof readFile !== "function") throw new TypeError("project_reader_requires_readFile");
  return {
    async inspect({ areas = ["architecture", "dependencies", "telemetry", "ai_core"] } = {}) {
      if (!Array.isArray(areas) || areas.length < 1 || areas.length > 4 || areas.some(a => !Object.hasOwn(PROJECT_AREAS, a))) {
        throw new Error("project_reader_area_not_allowlisted");
      }
      const paths = [...new Set(areas.flatMap(area => PROJECT_AREAS[area]))];
      const files = [];
      let totalBytes = 0;
      for (const path of paths) {
        let content;
        try { content = await readFile(path); } catch (error) {
          if (error && (error.code === "ENOENT" || error.code === "NOT_FOUND")) continue;
          throw error;
        }
        if (content == null) continue;
        const text = Buffer.isBuffer(content) ? content.toString("utf8") : String(content);
        const bytes = Buffer.byteLength(text, "utf8");
        if (bytes > MAX_FILE_BYTES) throw new Error("project_reader_file_limit_exceeded");
        totalBytes += bytes;
        if (totalBytes > MAX_TOTAL_BYTES) throw new Error("project_reader_total_limit_exceeded");
        files.push({ path, bytes, sha256: crypto.createHash("sha256").update(text).digest("hex"), content: text });
      }
      return { areas, files, fileCount: files.length, totalBytes, readOnly: true, executionAllowed: false, source: "allowlisted_repository_files" };
    }
  };
}
module.exports = { createProjectReader, PROJECT_AREAS, MAX_FILE_BYTES, MAX_TOTAL_BYTES };
