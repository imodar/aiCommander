import { constants } from "node:fs";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

/*
 * Server-side secret store (SECURITY.md: authenticated encryption, key
 * provisioned separately, strict permissions). It lives in
 * AICOMMANDER_SECRETS_DIR, which must be outside the data root so ordinary
 * data-root backups never carry the key:
 *
 *   <dir>/master.key          32 random bytes, 0600 (created on first start)
 *   <dir>/vault/<id>.json     AES-256-GCM {iv, tag, ct}; the secret id is the AAD,
 *                             so a blob copied to another id fails to decrypt
 *   <dir>/profiles/<acc>/     0700 home for an isolated CLI sign-in
 *
 * Values are only ever returned to server code that uses them (an outbound
 * request or a child process env); no route returns them.
 */

const ID_RE = /^[a-z0-9_-]{1,80}$/;

async function checkPrivateDir(dir: string, what: string): Promise<void> {
  const st = await lstat(dir);
  if (!st.isDirectory()) throw new Error(`${what} ${dir} must be a directory (not a symlink)`);
  if ((st.mode & 0o077) !== 0) throw new Error(`${what} ${dir} must be chmod 700`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`${what} ${dir} must be owned by the server user`);
}

async function writeFileAtomic(file: string, data: Buffer | string): Promise<void> {
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  const fh = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmp, file);
}

export class SecretVault {
  private constructor(
    readonly dir: string,
    private readonly key: Buffer,
  ) {}

  /** Opens (and on first use initialises) the store. Refuses a dir inside the data root. */
  static async open(dir: string, dataRoot: string): Promise<SecretVault> {
    const abs = path.resolve(dir);
    const rel = path.relative(path.resolve(dataRoot), abs);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) throw new Error("AICOMMANDER_SECRETS_DIR must be outside AICOMMANDER_DATA_ROOT (backups of the data root must not carry the key)");
    await checkPrivateDir(abs, "AICOMMANDER_SECRETS_DIR");
    for (const sub of ["vault", "profiles"]) {
      await mkdir(path.join(abs, sub), { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "EEXIST") throw e;
      });
      await checkPrivateDir(path.join(abs, sub), "secret store folder");
    }
    const keyFile = path.join(abs, "master.key");
    let key: Buffer;
    try {
      const fh = await open(keyFile, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const st = await fh.stat();
        if (!st.isFile() || (st.mode & 0o077) !== 0) throw new Error(`${keyFile} must be a regular file, chmod 600`);
        key = await fh.readFile();
      } finally {
        await fh.close();
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      key = randomBytes(32);
      const fh = await open(keyFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        await fh.writeFile(key);
        await fh.sync();
      } finally {
        await fh.close();
      }
    }
    if (key.length !== 32) throw new Error(`${keyFile} must hold exactly 32 bytes`);
    return new SecretVault(abs, key);
  }

  private file(id: string): string {
    if (!ID_RE.test(id)) throw new Error("invalid secret id");
    return path.join(this.dir, "vault", `${id}.json`);
  }

  async put(id: string, value: string): Promise<void> {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    c.setAAD(Buffer.from(`aicommander-secret:${id}`));
    const ct = Buffer.concat([c.update(value, "utf8"), c.final()]);
    const blob = JSON.stringify({ v: 1, iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), ct: ct.toString("base64") });
    await writeFileAtomic(this.file(id), blob);
  }

  async get(id: string): Promise<string | null> {
    let raw: string;
    try {
      raw = await readFile(this.file(id), { encoding: "utf8", flag: constants.O_RDONLY | constants.O_NOFOLLOW });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
    const b = JSON.parse(raw) as { v: number; iv: string; tag: string; ct: string };
    if (b.v !== 1) throw new Error("unknown secret format");
    const d = createDecipheriv("aes-256-gcm", this.key, Buffer.from(b.iv, "base64"));
    d.setAAD(Buffer.from(`aicommander-secret:${id}`));
    d.setAuthTag(Buffer.from(b.tag, "base64"));
    return Buffer.concat([d.update(Buffer.from(b.ct, "base64")), d.final()]).toString("utf8");
  }

  async delete(id: string): Promise<void> {
    await rm(this.file(id), { force: true });
  }

  /** Private home for an isolated CLI sign-in. Created 0700. */
  async profileDir(accountId: string, create = true): Promise<string> {
    if (!ID_RE.test(accountId)) throw new Error("invalid account id");
    const dir = path.join(this.dir, "profiles", accountId);
    if (create) {
      await mkdir(dir, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "EEXIST") throw e;
      });
    }
    await checkPrivateDir(dir, "profile");
    return dir;
  }

  async removeProfile(accountId: string): Promise<void> {
    if (!ID_RE.test(accountId)) throw new Error("invalid account id");
    const dir = path.join(this.dir, "profiles", accountId);
    const st = await stat(dir).catch(() => null);
    if (st?.isDirectory()) await rm(dir, { recursive: true, force: true });
  }
}
