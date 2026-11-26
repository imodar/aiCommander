import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

/*
 * Owner password hashing with Node's built-in scrypt (RFC 7914).
 * Format: scrypt$<N>$<r>$<p>$<salt base64url>$<hash base64url>
 */

const DEFAULTS = { N: 1 << 15, r: 8, p: 1, keyLen: 32 };

function derive(password: string, salt: Buffer, N: number, r: number, p: number, keyLen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize("NFC"), salt, keyLen, { N, r, p, maxmem: 256 * N * r }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

export async function hashPassword(password: string): Promise<string> {
  if (password.length < 12) throw new Error("password must be at least 12 characters");
  const salt = randomBytes(16);
  const { N, r, p, keyLen } = DEFAULTS;
  const key = await derive(password, salt, N, r, p, keyLen);
  return `scrypt$${N}$${r}$${p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export interface ParsedHash {
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  key: Buffer;
}

export function parseHash(stored: string): ParsedHash {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") throw new Error("unsupported password hash format");
  const [N, r, p] = parts.slice(1, 4).map(Number) as [number, number, number];
  // Bounds stop a tampered config from turning login into a CPU/memory DoS or a trivially weak hash.
  if (!Number.isInteger(Math.log2(N)) || N < 1 << 14 || N > 1 << 20 || r < 8 || r > 32 || p < 1 || p > 4 || 128 * N * r > 256 * 1024 * 1024) {
    throw new Error("password hash parameters out of range");
  }
  const salt = Buffer.from(parts[4]!, "base64url");
  const key = Buffer.from(parts[5]!, "base64url");
  if (salt.length < 16 || key.length < 32) throw new Error("password hash too short");
  return { N, r, p, salt, key };
}

export async function verifyPassword(password: string, stored: ParsedHash): Promise<boolean> {
  const key = await derive(password, stored.salt, stored.N, stored.r, stored.p, stored.key.length);
  return timingSafeEqual(key, stored.key);
}
