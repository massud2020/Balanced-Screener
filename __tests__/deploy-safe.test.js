"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const cp = require("child_process");

const repo = path.resolve(__dirname, "..");
const manifest = require("../tools/deploy-manifest.json");

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "bs-deploy-test-"));
  const home = path.join(base, "home");
  const project = path.join(base, "project");
  fs.mkdirSync(home);
  fs.mkdirSync(project);
  fs.mkdirSync(path.join(project, "tools"));
  fs.copyFileSync(path.join(repo, "tools/deploy-common.js"),
                  path.join(project, "tools/deploy-common.js"));
  fs.copyFileSync(path.join(repo, "tools/deploy-manifest.json"),
                  path.join(project, "tools/deploy-manifest.json"));

  for (const rel of manifest.webFiles) {
    const p = path.join(project, rel);
    fs.mkdirSync(path.dirname(p), {recursive:true});
    fs.writeFileSync(p, "source:" + rel);
  }
  fs.mkdirSync(path.join(project, "audio/en"), {recursive:true});
  fs.writeFileSync(path.join(project, "audio/en/sample.mp3"), "audio-sample");

  return {base, home, project};
}
function run(f, mode, extra = "") {
  const code = `
    const fs=require("fs");
    const path=require("path");
    ${extra}
    require("./tools/deploy-common").deploy(${JSON.stringify(mode)});
  `;
  return cp.spawnSync(process.execPath, ["-e", code], {
    cwd:f.project,
    env:{...process.env, HOME:f.home},
    encoding:"utf8"
  });
}
function cleanup(f) { fs.rmSync(f.base, {recursive:true, force:true}); }

describe("safe deployment", () => {
  test("web deploy copies allowlisted files and audio, preserving unrelated www files", () => {
    const f=fixture();
    try {
      const www=path.join(f.project,"www");
      fs.mkdirSync(www);
      fs.writeFileSync(path.join(www,"keep.txt"),"keep-me");
      const r=run(f,"web");
      expect(r.status).toBe(0);
      expect(fs.readFileSync(path.join(www,"engine.js"),"utf8")).toBe("source:engine.js");
      expect(fs.readFileSync(path.join(www,"audio/en/sample.mp3"),"utf8")).toBe("audio-sample");
      expect(fs.readFileSync(path.join(www,"keep.txt"),"utf8")).toBe("keep-me");
    } finally { cleanup(f); }
  });

  test("Android deploy copies only the three manifest files", () => {
    const f=fixture();
    try {
      const r=run(f,"android");
      expect(r.status).toBe(0);
      const dst=path.join(f.project,manifest.androidDestination);
      expect(fs.readdirSync(dst).sort()).toEqual(["engine.js","presets.js","scan.js"]);
    } finally { cleanup(f); }
  });

  test("missing source fails before destination changes", () => {
    const f=fixture();
    try {
      fs.unlinkSync(path.join(f.project,"engine.js"));
      const r=run(f,"android");
      expect(r.status).not.toBe(0);
      expect(fs.existsSync(path.join(f.project,manifest.androidDestination))).toBe(false);
    } finally { cleanup(f); }
  });

  test("path traversal in manifest is rejected", () => {
    const f=fixture();
    try {
      const p=path.join(f.project,"tools/deploy-manifest.json");
      const m=JSON.parse(fs.readFileSync(p,"utf8"));
      m.androidFiles[0]="../outside.js";
      fs.writeFileSync(p,JSON.stringify(m));
      const r=run(f,"android");
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/Path traversal rejected/);
    } finally { cleanup(f); }
  });

  test("source symlink is rejected", () => {
    const f=fixture();
    try {
      const src=path.join(f.project,"engine.js");
      const real=path.join(f.project,"real.js");
      fs.renameSync(src,real);
      fs.symlinkSync(real,src);
      const r=run(f,"android");
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/Symlink rejected/);
    } finally { cleanup(f); }
  });

  test("destination symlink is rejected", () => {
    const f=fixture();
    try {
      const dst=path.join(f.project,manifest.androidDestination);
      fs.mkdirSync(dst,{recursive:true});
      const real=path.join(f.project,"real-dest");
      fs.mkdirSync(real);
      fs.symlinkSync(real,path.join(dst,"engine.js"));
      const r=run(f,"android");
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/Symlink rejected/);
    } finally { cleanup(f); }
  });

  test("intermediate destination ancestor symlink is rejected", () => {
    const f=fixture();
    try {
      const android=path.join(f.project,"android");
      fs.mkdirSync(android);
      const realApp=path.join(f.project,"real-app");
      fs.mkdirSync(realApp);
      fs.symlinkSync(realApp,path.join(android,"app"),"dir");

      const r=run(f,"android");
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/Symlink rejected/);
      expect(fs.readdirSync(realApp)).toEqual([]);
    } finally { cleanup(f); }
  });

  test("backup failure leaves destination absent and creates no destination tree", () => {
    const f=fixture();
    try {
      fs.writeFileSync(path.join(f.home,".bs-deploy-backups"),"not-a-directory");
      const r=run(f,"android");
      expect(r.status).not.toBe(0);
      expect(fs.existsSync(path.join(f.project,manifest.androidDestination))).toBe(false);
    } finally { cleanup(f); }
  });

  test("mid-copy failure restores prior destination and removes temporary files", () => {
    const f=fixture();
    try {
      const dst=path.join(f.project,manifest.androidDestination);
      fs.mkdirSync(dst,{recursive:true});
      fs.writeFileSync(path.join(dst,"engine.js"),"old-engine");
      fs.writeFileSync(path.join(dst,"scan.js"),"old-scan");

      const extra = `
        const original=fs.copyFileSync;
        fs.copyFileSync=function(src,dest,...args) {
          if (String(src)===path.join(process.cwd(),"scan.js") &&
              String(dest).endsWith(".bs-deploy-tmp")) {
            throw new Error("injected-copy-failure");
          }
          return original.call(fs,src,dest,...args);
        };
      `;
      const r=run(f,"android",extra);
      expect(r.status).not.toBe(0);
      expect(fs.readFileSync(path.join(dst,"engine.js"),"utf8")).toBe("old-engine");
      expect(fs.readFileSync(path.join(dst,"scan.js"),"utf8")).toBe("old-scan");
      expect(fs.readdirSync(dst).some(n=>n.endsWith(".bs-deploy-tmp"))).toBe(false);
    } finally { cleanup(f); }
  });

  test("pre-existing temporary destination is preserved and deployment stops", () => {
    const f=fixture();
    try {
      const dst=path.join(f.project,manifest.androidDestination);
      fs.mkdirSync(dst,{recursive:true});
      fs.writeFileSync(path.join(dst,"engine.js"),"old-engine");
      const tmp=path.join(dst,"engine.js.bs-deploy-tmp");
      fs.writeFileSync(tmp,"keep-existing-temp");

      const r=run(f,"android");
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/Temporary destination already exists/);
      expect(fs.readFileSync(path.join(dst,"engine.js"),"utf8")).toBe("old-engine");
      expect(fs.readFileSync(tmp,"utf8")).toBe("keep-existing-temp");
    } finally { cleanup(f); }
  });


});
