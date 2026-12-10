import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager"
import type { ConnectionOptions } from "tls"
import { readGeneratedPassword } from "./generated-password"
import { readRolePasswordSecret } from "./role-password-secret"
import type {
  EngineDatabaseProperties,
  EngineRoleProperties,
  EngineSchemaProperties,
  EngineSqlProperties,
} from "./types"

export interface EngineConnectionConfig {
  host: string
  port: number
  user: string
  password: string
  database: string
  ssl?: boolean | ConnectionOptions
}

export abstract class AbstractEngine {
  protected log: (message?: any, ...optionalParams: any[]) => void

  constructor(private readonly getRemainingTimeInMillis?: () => number) {
    this.log =
      process.env.LOGGER === "true"
        ? console.debug
        : (_message?: any, ..._optionalParams: any[]) => {}
  }

  /**
   * SQL to create a database.
   *
   * @param exists true when `IfNotExists` is set and the database already
   * exists: the engine then returns only what adopting it needs.
   */
  abstract createDatabase(
    resourceId: string,
    props: EngineDatabaseProperties,
    exists?: boolean
  ): string | string[]
  abstract updateDatabase(
    resourceId: string,
    oldResourceId: string,
    props: EngineDatabaseProperties
  ): string | string[]
  abstract deleteDatabase(resourceId: string, masterUser: string): string | string[]

  abstract createRole(resourceId: string, props: EngineRoleProperties): Promise<string | string[]>
  abstract updateRole(
    resourceId: string,
    oldResourceId: string,
    props: EngineRoleProperties,
    oldProps: EngineRoleProperties
  ): Promise<string | string[]>
  abstract deleteRole(resourceId: string, props: EngineRoleProperties): Promise<string | string[]>

  abstract createSchema(resourceId: string, props: EngineSchemaProperties): string | string[]
  abstract updateSchema(
    resourceId: string,
    oldResourceId: string,
    props: EngineSchemaProperties
  ): string | string[]
  abstract deleteSchema(resourceId: string, props: EngineSchemaProperties): string | string[]

  abstract createSql(resourceId: string, props: EngineSqlProperties): string | string[]
  abstract updateSql(
    resourceId: string,
    oldResourceId: string,
    props: EngineSqlProperties
  ): string | string[]
  abstract deleteSql(resourceId: string, props: EngineSqlProperties): string | string[]

  abstract createIamGrant(roleName: string, iamArn: string): string | string[]
  abstract updateIamGrant(
    roleName: string,
    oldRoleName: string,
    iamArn: string,
    oldIamArn: string
  ): string | string[]
  abstract deleteIamGrant(roleName: string, iamArn: string): string | string[]

  /**
   * Load connection state required before SQL is rendered.
   * MySQL literal escaping depends on the session SQL mode, so the handler
   * calls this before create/update/delete SQL is built.
   */
  async prepare(_config: EngineConnectionConfig): Promise<void> {}

  /**
   * Whether a database exists, for `IfNotExists`. Engines whose create
   * statement is already idempotent need not override this.
   */
  async databaseExists(_resourceId: string, _config: EngineConnectionConfig): Promise<boolean> {
    return false
  }

  abstract executeSQL(
    sql: string | string[],
    config: EngineConnectionConfig,
    sensitive?: boolean
  ): Promise<any>

  protected async getRolePassword(props: EngineRoleProperties): Promise<string> {
    if (props.PasswordParameterName) return readGeneratedPassword(props.PasswordParameterName)
    if (!props.PasswordArn) throw new Error("No PasswordArn provided")
    const password = await this.getPassword(props.PasswordArn)
    if (!password) throw new Error(`Cannot parse password from ${props.PasswordArn}`)
    return password
  }

  /**
   * Parse the password field from the secret, if present.
   */
  protected async getPassword(arn: string): Promise<string | void> {
    if (!arn) return
    const secrets_client = new SecretsManagerClient({
      requestHandler: {
        connectionTimeout: 5000,
        requestTimeout: 10000,
      },
    })
    const secret = await readRolePasswordSecret(secrets_client, arn, this.getRemainingTimeInMillis)
    if (secret.SecretString) {
      const json = JSON.parse(secret.SecretString)
      return json.password
    }
  }
}
