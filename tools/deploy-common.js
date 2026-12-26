"use strict";
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const ROOT = path.resolve(__dirname, "..");
const MANIFEST = require("./deploy-manifest.json");

function hash(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
function inside(base, rel) {
  if (path.isAbsolute(rel)) throw new Error("Absolute path rejected: " + rel);
  const out = path.resolve(base, rel);
  if (out !== base && !out.startsWith(base + path.sep))
    throw new Error("Path traversal rejected: " + rel);
  return out;
}
function assertNoSymlink(base, rel) {
  const absoluteBase = path.resolve(base);
  let current = path.parse(absoluteBase).root;
  const parts = absoluteBase.slice(current.length)
    .split(path.sep).filter(Boolean);
  parts.push(...rel.split(/[\\/]+/).filter(Boolean));

  for (const part of parts) {
    current = path.join(current, part);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if (err.code === "ENOENT") break;
      throw err;
    }
    if (stat.isSymbolicLink())
      throw new Error("Symlink rejected: " + current);
  }
}
function walk(dir, base, out) {
  for (const ent of fs.readdirSync(dir, {withFileTypes:true})) {
    const p = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) throw new Error("Symlink rejected: " + p);
    if (ent.isDirectory()) walk(p, base, out);
    else if (ent.isFile()) out.push(path.relative(base, p).split(path.sep).join("/"));
  }
}
function makeDirsTracked(dir, created) {
  const missing = [];
  let p = dir;
  while (!fs.existsSync(p)) {
    missing.push(p);
    const parent = path.dirname(p);
    if (parent === p) throw new Error("Cannot resolve directory: " + dir);
    p = parent;
  }
  if (!fs.lstatSync(p).isDirectory() || fs.lstatSync(p).isSymbolicLink())
    throw new Error("Unsafe destination parent: " + p);
  for (const d of missing.reverse()) {
    fs.mkdirSync(d);
    created.push(d);
  }
}
function deploy(mode) {
  if (mode !== "web" && mode !== "android")
    throw new Error("Unknown deploy mode: " + mode);

  const web = mode === "web";
  const destRoot = path.resolve(ROOT, web ? "www" : MANIFEST.androidDestination);
  const rels = web ? [...MANIFEST.webFiles] : [...MANIFEST.androidFiles];

  if (web) {
    for (const d of MANIFEST.webDirectories) {
      const srcDir = inside(ROOT, d);
      assertNoSymlink(ROOT, d);
      if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory())
        throw new Error("Required source directory missing: " + d);
      walk(srcDir, ROOT, rels);
    }
  }
  if (new Set(rels).size !== rels.length)
    throw new Error("Duplicate manifest paths");

  // Full source and destination preflight; no destination directories are created here.
  const items = rels.map(rel => {
    const src = inside(ROOT, rel);
    const dst = inside(destRoot, rel);
    assertNoSymlink(ROOT, rel);
    assertNoSymlink(destRoot, rel);
    if (!fs.existsSync(src) || !fs.lstatSync(src).isFile())
      throw new Error("Required source file missing or not a regular file: " + rel);
    if (fs.existsSync(dst) && !fs.lstatSync(dst).isFile())
      throw new Error("Destination is not a regular file: " + rel);
    return {rel, src, dst, sourceHash: hash(src)};
  });

  const backup = path.join(os.homedir(), ".bs-deploy-backups",
    Date.now() + "-" + mode);
  const changed = [];
  const createdDirs = [];
  const temps = [];

  try {
    // Backup all existing destination files before changing destination state.
    fs.mkdirSync(backup, {recursive:true});
    for (const item of items) {
      if (fs.existsSync(item.dst)) {
        const b = inside(backup, item.rel);
        fs.mkdirSync(path.dirname(b), {recursive:true});
        fs.copyFileSync(item.dst, b);
        if (hash(b) !== hash(item.dst))
          throw new Error("Backup hash mismatch: " + item.rel);
      }
    }

    // Only now create destination directories.
    for (const item of items)
      makeDirsTracked(path.dirname(item.dst), createdDirs);

    for (const item of items) {
      if (hash(item.src) !== item.sourceHash)
        throw new Error("Source changed during deployment: " + item.rel);

      const tmp = item.dst + ".bs-deploy-tmp";
      if (fs.existsSync(tmp))
        throw new Error("Temporary destination already exists: " + item.rel);
      temps.push(tmp);

      fs.copyFileSync(item.src, tmp);
      fs.renameSync(tmp, item.dst);
      changed.push(item);

      if (hash(item.dst) !== item.sourceHash)
        throw new Error("Destination hash mismatch: " + item.rel);
    }

    console.log("DEPLOY_VERIFIED=" + mode);
    console.log("FILES_COPIED=" + items.length);
    console.log("BACKUP=" + backup);
  } catch (err) {
    for (const tmp of temps) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    }
    for (const item of changed.reverse()) {
      const b = inside(backup, item.rel);
      if (fs.existsSync(b)) {
        fs.copyFileSync(b, item.dst);
      } else if (fs.existsSync(item.dst)) {
        fs.unlinkSync(item.dst);
      }
    }
    for (const dir of createdDirs.reverse()) {
      try { fs.rmdirSync(dir); } catch (_) {}
    }
    throw err;
  }
}
module.exports = {deploy};
