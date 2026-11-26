import { hashPassword } from "../auth/password";

/*
 * Prints an AICOMMANDER_OWNER_PASSWORD_HASH value. The password is read from
 * stdin (never from argv, which is visible in the process list and shell
 * history):  printf '%s' "$PW" | npm run -s hash-password
 */
async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const password = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  process.stdout.write(`${await hashPassword(password)}\n`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
