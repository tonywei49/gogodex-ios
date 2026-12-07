const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { resolveAgyPath } = require("../src/antigravity-acp-client");

const homeDir = "/Users/tester";

function fileSystemWith(executables) {
  return {
    accessSync(candidate) {
      if (!executables.includes(candidate)) {
        throw new Error("ENOENT");
      }
    },
  };
}

test("finds agy where the CLI installer puts it, without it on PATH", () => {
  const installed = path.join(homeDir, ".local", "bin", "agy");
  assert.equal(
    resolveAgyPath({ env: { PATH: "/usr/bin:/bin" }, fileSystem: fileSystemWith([installed]), homeDir }),
    installed
  );
});

test("finds agy installed by the Antigravity desktop app", () => {
  const installed = path.join(homeDir, ".gemini", "bin", "agy");
  assert.equal(
    resolveAgyPath({ env: { PATH: "/usr/bin:/bin" }, fileSystem: fileSystemWith([installed]), homeDir }),
    installed
  );
});

test("falls back to PATH, and prefers GOGODEX_AGY_PATH over everything", () => {
  assert.equal(
    resolveAgyPath({ env: { PATH: "/opt/tools" }, fileSystem: fileSystemWith(["/opt/tools/agy"]), homeDir }),
    "/opt/tools/agy"
  );
  assert.equal(
    resolveAgyPath({ env: { GOGODEX_AGY_PATH: "/custom/agy", PATH: "" }, fileSystem: fileSystemWith([]), homeDir }),
    "/custom/agy"
  );
  assert.equal(resolveAgyPath({ env: { PATH: "" }, fileSystem: fileSystemWith([]), homeDir }), "");
});
