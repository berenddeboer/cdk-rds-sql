import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto"
import * as fs from "node:fs"
import type { ConnectionOptions } from "node:tls"
import { format as pgFormat } from "node-pg-format"
import { Client, type ClientConfig } from "pg"
import { AbstractEngine, type EngineConnectionConfig } from "./engine.abstract"
import type {
  EngineDatabaseProperties,
  EngineRoleProperties,
  EngineSchemaProperties,
  EngineSqlProperties,
} from "./types"

export class PostgresqlEngine extends AbstractEngine {
  createDatabase(
    resourceId: string,
    props: EngineDatabaseProperties,
    exists?: boolean
  ): string | string[] {
    const owner = props?.Owner
    if (exists) {
      // Adopting an existing database (IfNotExists): only make sure of its owner.
      return owner ? [pgFormat("alter database %I owner to %I", resourceId, owner)] : []
    }
    if (owner) {
      return [
        pgFormat("create database %I", resourceId),
        pgFormat("alter database %I owner to %I", resourceId, owner),
      ]
    } else {
      return pgFormat("create database %I", resourceId)
    }
  }

  updateDatabase(
    resourceId: string,
    oldResourceId: string,
    props: EngineDatabaseProperties
  ): string[] {
    const statements: string[] = []
    if (resourceId !== oldResourceId) {
      if (props?.MasterOwner) {
        statements.push(pgFormat("alter database %I owner to %I", oldResourceId, props.MasterOwner))
      }
      statements.push(pgFormat("alter database %I rename to %I", oldResourceId, resourceId))
    }
    const owner = props?.Owner
    if (owner) {
      statements.push(pgFormat("alter database %I owner to %I", resourceId, props.Owner))
    }
    return statements
  }

  deleteDatabase(resourceId: string, masterUser: string): string[] {
    return [
      pgFormat(
        "select pg_terminate_backend(pg_stat_activity.pid) from pg_stat_activity where datname = %L",
        resourceId
      ),
      pgFormat(
        "DO $$BEGIN\nIF EXISTS (select from pg_database WHERE datname = %L) THEN alter database %I owner to %I; END IF;\nEND$$;",
        resourceId,
        resourceId,
        masterUser
      ),
      pgFormat("drop database if exists %I", resourceId),
    ]
  }

  async createRole(resourceId: string, props: EngineRoleProperties): Promise<string[]> {
    const sql = ["start transaction"]

    let create: string
    let adopt: string
    if (props?.EnableIamAuth) {
      // Create role for IAM authentication
      create = pgFormat("create role %I with login", resourceId)
      adopt = pgFormat("alter role %I with login", resourceId)
    } else {
      // Create role with password authentication
      const password = await this.rolePasswordForSql(props)
      create = pgFormat("create role %I with login password %L", resourceId, password)
      // An adopted role takes the password this resource manages.
      adopt = pgFormat("alter role %I with login password %L", resourceId, password)
    }

    if (props?.IfNotExists) {
      const body = pgFormat(
        "\nBEGIN\n  IF NOT EXISTS (select from pg_catalog.pg_roles where rolname = %L) THEN\n    %s;\n  ELSE\n    %s;\n  END IF;\nEND",
        resourceId,
        create,
        adopt
      )
      // Dollar quoting ignores inner SQL quotes, so avoid collisions anywhere in the body.
      let tag = "cdk_rds_sql"
      while (body.includes(`$${tag}$`)) {
        tag += "_"
      }
      sql.push(`DO $${tag}$${body}$${tag}$;`)
    } else {
      sql.push(create)
    }

    if (props?.EnableIamAuth) {
      sql.push(pgFormat("grant rds_iam to %I", resourceId))
    }

    if (props?.DatabaseName) {
      sql.push(
        pgFormat(
          `DO $$
BEGIN
  IF EXISTS (select from pg_database where datname = '%s' and datistemplate = false) THEN
    grant connect on database %I to %I;
  END IF;
END$$;`,
          props.DatabaseName,
          props.DatabaseName,
          resourceId
        )
      )
    }

    sql.push("commit")
    return sql
  }

  async updateRole(
    resourceId: string,
    oldResourceId: string,
    props: EngineRoleProperties,
    oldProps: EngineRoleProperties
  ): Promise<string[]> {
    const sql = ["start transaction"]

    if (oldResourceId !== resourceId) {
      sql.push(pgFormat("alter role %I rename to %I", oldResourceId, resourceId))
    }

    // Handle authentication method changes
    if (props?.EnableIamAuth && !oldProps?.EnableIamAuth) {
      // Switching from password to IAM auth
      sql.push(pgFormat("grant rds_iam to %I", resourceId))
    } else if (!props.EnableIamAuth) {
      if (oldProps.EnableIamAuth) {
        sql.push(pgFormat("revoke rds_iam from %I", resourceId))
      }
      if (
        props.PasswordParameterName &&
        props.PasswordParameterName === oldProps.PasswordParameterName &&
        !oldProps.EnableIamAuth
      ) {
        // Check that the managed parameter still exists without rewriting its verifier.
        await this.getRolePassword(props)
      } else if (props.PasswordArn || props.PasswordParameterName) {
        const password = await this.rolePasswordForSql(props)
        sql.push(pgFormat("alter role %I with password %L", resourceId, password))
      }
    }

    // Check if database name has changed
    if (
      oldProps?.DatabaseName &&
      props?.DatabaseName &&
      oldProps.DatabaseName !== props.DatabaseName
    ) {
      // Revoke from old database
      sql.push(
        pgFormat(
          `DO $$
BEGIN
  IF EXISTS (select from pg_database where datname = '%s' and datistemplate = false) THEN
    revoke connect on database %I from %I;
  END IF;
END$$;`,
          oldProps.DatabaseName,
          oldProps.DatabaseName,
          resourceId
        )
      )
    }

    if (props?.DatabaseName) {
      sql.push(
        pgFormat(
          `DO $$
BEGIN
  IF EXISTS (select from pg_database where datname = '%s' and datistemplate = false) THEN
    grant connect on database %I to %I;
  END IF;
END$$;`,
          props.DatabaseName,
          props.DatabaseName,
          resourceId
        )
      )
    }

    sql.push("commit")
    return sql
  }

  async deleteRole(resourceId: string, props: EngineRoleProperties): Promise<string[]> {
    return [
      "start transaction",
      pgFormat(
        `DO $$
BEGIN
  IF EXISTS (select from pg_catalog.pg_roles WHERE rolname = '%s') AND EXISTS (select from pg_database WHERE datname = '%s') THEN
    revoke all privileges on database %I from %I;
  END IF;
END$$;`,
        resourceId,
        props?.DatabaseName,
        props?.DatabaseName,
        resourceId
      ),
      pgFormat("drop role if exists %I", resourceId),
      "commit",
    ]
  }

  createSchema(resourceId: string, props: EngineSchemaProperties): string[] {
    const sql: string[] = [pgFormat("create schema if not exists %I", resourceId)]
    if (props?.RoleName) {
      sql.push(...this.grantRoleForSchema(resourceId, props.RoleName))
    }
    return sql
  }

  updateSchema(resourceId: string, oldResourceId: string, props: EngineSchemaProperties): string[] {
    const sql: string[] = []
    if (props?.RoleName) {
      sql.push(...this.revokeRoleFromSchema(oldResourceId, props.RoleName))
    }
    sql.push(pgFormat("alter schema %I rename to %I", oldResourceId, resourceId))
    if (props?.RoleName) {
      sql.push(...this.grantRoleForSchema(resourceId, props.RoleName))
    }
    return sql
  }

  deleteSchema(resourceId: string, props: EngineSchemaProperties): string[] {
    const sql: string[] = []
    if (props?.RoleName) {
      sql.push(...this.revokeRoleFromSchema(resourceId, props.RoleName))
    }
    sql.push(pgFormat("drop schema if exists %I cascade", resourceId))
    return sql
  }

  createSql(_resourceId: string, props: EngineSqlProperties): string {
    return props?.Statement || ""
  }

  updateSql(_resourceId: string, _oldResourceId: string, props: EngineSqlProperties): string {
    return props?.Statement || ""
  }

  deleteSql(_resourceId: string, props: EngineSqlProperties): string {
    return props?.Rollback || ""
  }

  private grantRoleForSchema(schema: string, roleName: string): string[] {
    return [
      pgFormat("GRANT USAGE ON SCHEMA %I TO %I", schema, roleName),
      pgFormat("GRANT CREATE ON SCHEMA %I TO %I", schema, roleName),
    ]
  }

  private revokeRoleFromSchema(schema: string, roleName: string): string[] {
    return [
      pgFormat("REVOKE CREATE ON SCHEMA %I FROM %I", schema, roleName),
      pgFormat("REVOKE ALL ON SCHEMA %I FROM %I", schema, roleName),
    ]
  }

  createIamGrant(_roleName: string, _iamArn: string): string | string[] {
    throw new Error("IAM grants are only supported with DSQL clusters")
  }

  updateIamGrant(
    _roleName: string,
    _oldRoleName: string,
    _iamArn: string,
    _oldIamArn: string
  ): string | string[] {
    throw new Error("IAM grants are only supported with DSQL clusters")
  }

  deleteIamGrant(_roleName: string, _iamArn: string): string | string[] {
    throw new Error("IAM grants are only supported with DSQL clusters")
  }

  override async databaseExists(
    resourceId: string,
    config: EngineConnectionConfig
  ): Promise<boolean> {
    const pg_client = new Client(this.clientParams(config))
    await pg_client.connect()
    try {
      const result = await pg_client.query("select 1 from pg_database where datname = $1", [
        resourceId,
      ])
      return (result.rowCount ?? 0) > 0
    } finally {
      await pg_client.end()
    }
  }

  async executeSQL(
    sql: string | string[],
    config: EngineConnectionConfig,
    sensitive = false
  ): Promise<void> {
    const params = this.clientParams(config)
    if (!sensitive) this.log("Executing SQL", sql)

    const pg_client = new Client(params)
    await pg_client.connect()
    try {
      if (typeof sql === "string") {
        await pg_client.query(sql)
      } else if (sql) {
        await Promise.all(
          sql.map((statement) => {
            return pg_client.query(statement)
          })
        )
      }
    } finally {
      await pg_client.end()
    }
  }

  private async rolePasswordForSql(props: EngineRoleProperties): Promise<string> {
    const password = await this.getRolePassword(props)
    return props.PasswordParameterName ? scramVerifier(password) : password
  }

  private clientParams(config: EngineConnectionConfig): ClientConfig {
    const isSslEnabled = process.env.SSL ? JSON.parse(process.env.SSL) : true
    const ssl: ConnectionOptions | false = isSslEnabled
      ? {
          ca: fs.readFileSync(`${process.env.LAMBDA_TASK_ROOT}/global-bundle.pem`),
          rejectUnauthorized: true,
        }
      : false

    const params: ClientConfig = {
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      database: config.database,
      connectionTimeoutMillis: Number(process.env.CONNECTION_TIMEOUT) ?? 30000,
      ssl,
    }

    this.log(
      `Connecting to PostgreSQL host ${params.host}:${params.port}${
        ssl ? " using a secure connection" : ""
      }, database ${params.database} as ${params.user}`
    )
    return params
  }
}

// PostgreSQL accepts a SCRAM verifier in CREATE/ALTER ROLE. This keeps the
// generated ASCII password out of server-side statement and error logs.
function scramVerifier(password: string): string {
  const iterations = 4096
  const salt = randomBytes(16)
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256")
  const clientKey = createHmac("sha256", salted).update("Client Key").digest()
  const storedKey = createHash("sha256").update(clientKey).digest("base64")
  const serverKey = createHmac("sha256", salted).update("Server Key").digest("base64")
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey}:${serverKey}`
}
