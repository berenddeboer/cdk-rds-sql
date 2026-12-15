import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { StartedTestContainer } from "testcontainers"

export interface MysqlTestTls {
  readonly ssl: { ca: string; rejectUnauthorized: true }
  cleanup(): void
}

// Use the container's own CA for both the Lambda handler and direct test connections.
// mysql2 validates the chain; hostname matching is a separate opt-in (verifyIdentity).
export async function mysqlTestTls(container: StartedTestContainer): Promise<MysqlTestTls> {
  const { stdout: ca, exitCode } = await container.exec(["cat", "/var/lib/mysql/ca.pem"])
  if (exitCode !== 0 || !ca.includes("-----BEGIN CERTIFICATE-----")) {
    throw new Error("Could not read the MySQL container CA")
  }
  const root = mkdtempSync(join(tmpdir(), "mysql-tls-"))
  const previous = { SSL: process.env.SSL, LAMBDA_TASK_ROOT: process.env.LAMBDA_TASK_ROOT }
  function cleanup() {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
  try {
    writeFileSync(join(root, "global-bundle.pem"), ca)
    process.env.SSL = "true"
    process.env.LAMBDA_TASK_ROOT = root
    return { ssl: { ca, rejectUnauthorized: true }, cleanup }
  } catch (error) {
    cleanup()
    throw error
  }
}
