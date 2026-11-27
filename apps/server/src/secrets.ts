import { constants } from "node:fs";
import { open } from "node:fs/promises";

/**
 * Reads a credential the owner placed on the server (token, API key, private
 * key). The file must be a regular file, not group/other accessible, owned by
 * the server user, and small. The content is never logged or returned to a
 * client; callers keep it in memory only.
 */
export async function readSecretFile(file: string, what: string, maxBytes = 16 * 1024): Promise<string> {
  let fh;
  try {
    fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (e) {
    throw new Error(`${what}: cannot open ${file} (${(e as NodeJS.ErrnoException).code ?? "error"})`);
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error(`${what}: ${file} is not a regular file`);
    if ((st.mode & 0o077) !== 0) throw new Error(`${what}: ${file} must be chmod 600`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`${what}: ${file} must be owned by the server user`);
    if (st.size > maxBytes) throw new Error(`${what}: ${file} is larger than ${maxBytes} bytes`);
    const text = (await fh.readFile("utf8")).trim();
    if (!text) throw new Error(`${what}: ${file} is empty`);
    return text;
  } finally {
    await fh.close();
  }
}
