import { execFileSync } from "node:child_process"
import { closeSync, lstatSync, mkdirSync, openSync, statfsSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"

function local(dir) {
  if (process.platform === "darwin") {
    // Darwin's f_type is dynamic. Require a local disk-backed volume.
    const output = execFileSync("/bin/df", ["-l", dir], {encoding: "utf8", timeout: 2000})
    return /^\/dev\/disk\d+\S*\s/m.test(output)
  }
  // ext, XFS, Btrfs, tmpfs, overlay. Unknown mounts fail closed.
  return process.platform === "linux" &&
    [0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x794c7630].includes(statfsSync(dir).type >>> 0)
}

function privatePath(file) {
  if (!isAbsolute(file) || file !== resolve(file) || file.includes("\0")) throw new Error("Invalid Pass path")
  const dir = dirname(file)
  // Do not follow an intermediate symlink while creating a profile. macOS
  // exposes its system temporary directories via root-owned aliases.
  let path = "/"
  for (const part of dir.split("/").slice(1)) {
    path = join(path, part)
    const stat = lstatSync(path, {throwIfNoEntry: false})
    if (!stat) break
    if (stat.isSymbolicLink() && !(process.platform === "darwin" &&
        stat.uid === 0 && ["/var", "/tmp"].includes(path))) throw new Error("Unsafe Pass directory link")
  }
  mkdirSync(dir, {recursive: true, mode: 0o700})
  const parent = lstatSync(dir)
  if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o7777) !== 0o700 ||
      !local(dir)) throw new Error("Unsafe Pass directory or unsupported filesystem")
  try {
    closeSync(openSync(file, "wx", 0o600))
  } catch (error) {
    if (error.code !== "EEXIST") throw error
  }
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const stat = lstatSync(file + suffix, {throwIfNoEntry: false})
    if (!stat && suffix) continue
    if (!stat?.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
        (stat.mode & 0o7777) !== 0o600) throw new Error("Unsafe Pass file")
  }
}

const schema = `
  CREATE TABLE metadata (singleton INTEGER PRIMARY KEY CHECK(singleton=1), profile TEXT NOT NULL);
  CREATE TABLE orders (id TEXT PRIMARY KEY, body TEXT NOT NULL);
  CREATE TABLE records (space TEXT, key TEXT, version INTEGER NOT NULL, data TEXT NOT NULL,
                        PRIMARY KEY(space,key));
  CREATE TABLE tasks (id TEXT PRIMARY KEY, body TEXT NOT NULL);
  CREATE INDEX queue ON tasks (json_extract(body,'$.kind'), json_extract(body,'$.target'),
    json_extract(body,'$.state'), json_extract(body,'$.due'), id);
  CREATE TABLE events (rev INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, type TEXT NOT NULL,
                       now INTEGER NOT NULL, digest TEXT NOT NULL, receipt TEXT NOT NULL);
  PRAGMA user_version=1;
`

// Never yield to another caller between BEGIN and COMMIT.
export function transaction(db, write, fn) {
  db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN")
  try {
    const value = fn()
    db.exec("COMMIT")
    return value
  } catch (error) {
    try { db.exec("ROLLBACK") } catch {}
    throw error
  }
}

export function verify(db, profile) {
  if (db.prepare("PRAGMA user_version").get().user_version !== 1) throw new Error("Unsupported Pass schema")
  if (db.prepare("SELECT profile FROM metadata WHERE singleton=1").get()?.profile !== profile) {
    throw new Error("Pass profile mismatch")
  }
}

export function connect(file, profile) {
  if (!["home", "work"].includes(profile)) throw new Error("Invalid Pass profile")
  privatePath(file)
  const db = new DatabaseSync(file)
  try {
    db.exec("PRAGMA busy_timeout=1000; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON")
    transaction(db, true, () => {
      const {user_version: version} = db.prepare("PRAGMA user_version").get()
      if (version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema").get()) {
        db.exec(schema)
        db.prepare("INSERT INTO metadata VALUES (1,?)").run(profile)
      }
      verify(db, profile)
      if (db.prepare("PRAGMA quick_check").get().quick_check !== "ok") throw new Error("Corrupt Pass")
    })
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
