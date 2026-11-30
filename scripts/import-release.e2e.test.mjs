import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {createServer} from "node:http";
import {promises as fs} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

const script = path.resolve("scripts/import-release.mjs");
const execFileAsync = promisify(execFile);

test("the updater imports a signed release archive and updates the listing", async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "rumahl-import-"));
  const release = path.join(workspace, "release");
  await fs.mkdir(path.join(workspace, "apps", "app.test"), {recursive: true});
  await fs.mkdir(release, {recursive: true});
  await fs.writeFile(path.join(workspace, "store.config.json"), JSON.stringify({
    name: "Test", rawBaseUrl: "https://example.test", apps: {"app.test": {repository: "rumahl/app-test"}}
  }));
  await fs.writeFile(path.join(workspace, "apps", "app.test", "listing.json"), JSON.stringify({
    schemaVersion: 1, id: "app.test", title: "Test", release: "1.0.0", releaseNotes: ""
  }));
  await fs.writeFile(path.join(release, "package.json"), "{\"formatVersion\":1}\n");
  await fs.writeFile(path.join(release, "package.sig.json"), "{\"formatVersion\":1}\n");
  await fs.writeFile(path.join(release, "payload.txt"), "hello\n");
  const archive = path.join(workspace, "release.tar.gz");
  await execFileAsync("tar", ["-czf", archive, "-C", release, "."]);
  const bytes = await fs.readFile(archive);

  const server = createServer((request, response) => {
    if (request.url === "/repos/rumahl/app-test/releases/tags/v1.0.1") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        tag_name: "v1.0.1",
        body: "Release notes",
        assets: [{name: "release.tar.gz", url: `http://127.0.0.1:${port}/asset`, size: bytes.length}]
      }));
      return;
    }
    if (request.url === "/asset") {
      response.writeHead(302, {location: `http://127.0.0.1:${port}/object`});
      response.end();
      return;
    }
    if (request.url === "/object") {
      response.setHeader("content-type", "application/octet-stream");
      response.end(bytes);
      return;
    }
    response.writeHead(404).end();
  });
  const port = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const run = () => execFileAsync("node", [script, "--app", "app.test", "--version", "1.0.1", "--repository", "rumahl/app-test"], {
    cwd: workspace,
    env: {...process.env, GH_TOKEN: "test", RUMAHL_GITHUB_API: `http://127.0.0.1:${port}`},
    encoding: "utf8",
  });

  await run();
  const imported = await fs.readFile(path.join(workspace, "apps", "app.test", "releases", "1.0.1", "payload.txt"), "utf8");
  assert.equal(imported, "hello\n");
  const listing = JSON.parse(await fs.readFile(path.join(workspace, "apps", "app.test", "listing.json"), "utf8"));
  assert.equal(listing.release, "1.0.1");
  assert.equal(listing.releaseNotes, "Release notes");
  const duplicate = await run();
  assert.match(duplicate.stdout, /already imported/);
  await fs.rm(workspace, {recursive: true, force: true});
});
