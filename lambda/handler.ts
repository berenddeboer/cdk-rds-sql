import * as crypto from "node:crypto"
import {
  GetSecretValueCommand,
  type GetSecretValueCommandOutput,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager"
import {
  AddTagsToResourceCommand,
  DeleteParameterCommand,
  PutParameterCommand,
  SSMClient,
} from "@aws-sdk/client-ssm"
import type {
  CloudFormationCustomResourceCreateEvent,
  CloudFormationCustomResourceDeleteEvent,
  CloudFormationCustomResourceUpdateEvent,
  Context,
} from "aws-lambda"
import { backOff } from "exponential-backoff"
import { RdsSqlResource } from "../src/enum"
import type { EngineConnectionConfig } from "./engine.abstract"
import { createEngine } from "./engine.factory"
import { manageGeneratedPassword } from "./generated-password"
import { readRolePasswordSecret } from "./role-password-secret"
import type {
  CustomResourceResponse,
  EngineDatabaseProperties,
  EngineIamGrantProperties,
  EngineRoleProperties,
  EngineSchemaProperties,
  EngineSqlProperties,
  ParameterPasswordProperties,
  ResourceProperties,
} from "./types"

const maxAttempts = 20

const log: (message?: unknown, ...optionalParams: unknown[]) => void =
  process.env.LOGGER === "true" ? console.debug : () => {}

interface ConnectionSecret {
  host: string
  port: number
  username: string
  dbname: string
  engine?: string
  password?: string
}

const secrets_client = new SecretsManagerClient({})

// Helper functions to extract engine properties from CloudFormation properties
// These functions throw if the resource type doesn't match the expected type
function parseBoolean(value: unknown): boolean {
  return value === true || value === "true" || value === "1"
}

function toDatabaseEngineProps(props: ResourceProperties): EngineDatabaseProperties {
  if (props.Resource !== RdsSqlResource.DATABASE) {
    throw new Error(`Expected DATABASE resource, got ${props.Resource}`)
  }
  return {
    ...props,
    IfNotExists: parseBoolean(props.IfNotExists),
  }
}

function parseMaxUserConnections(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined
  }
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value
  }
  if (typeof value === "string" && /^(0|[1-9]\d*)$/.test(value)) {
    return Number(value)
  }
  throw new Error(`MaxUserConnections must be a non-negative integer, got ${String(value)}`)
}

function toRoleEngineProps(props: ResourceProperties): EngineRoleProperties {
  if (props.Resource !== RdsSqlResource.ROLE) {
    throw new Error(`Expected ROLE resource, got ${props.Resource}`)
  }
  // Convert string 'true'/'false' to boolean for EnableIamAuth.
  // CloudFormation stringifies custom resource numbers; accept either form.
  return {
    ...props,
    EnableIamAuth: parseBoolean(props.EnableIamAuth),
    MaxUserConnections: parseMaxUserConnections(props.MaxUserConnections),
    IfNotExists: parseBoolean(props.IfNotExists),
  }
}

function toSchemaEngineProps(props: ResourceProperties): EngineSchemaProperties {
  if (props.Resource !== RdsSqlResource.SCHEMA) {
    throw new Error(`Expected SCHEMA resource, got ${props.Resource}`)
  }
  return props
}

function toSqlEngineProps(props: ResourceProperties): EngineSqlProperties {
  if (props.Resource !== RdsSqlResource.SQL) {
    throw new Error(`Expected SQL resource, got ${props.Resource}`)
  }
  return props
}

function toIamGrantEngineProps(props: ResourceProperties): EngineIamGrantProperties {
  if (props.Resource !== RdsSqlResource.IAM_GRANT) {
    throw new Error(`Expected IAM_GRANT resource, got ${props.Resource}`)
  }
  return props
}

export const handler = async (
  event:
    | CloudFormationCustomResourceCreateEvent<ResourceProperties>
    | CloudFormationCustomResourceUpdateEvent<ResourceProperties>
    | CloudFormationCustomResourceDeleteEvent<ResourceProperties>,
  context?: Pick<Context, "getRemainingTimeInMillis">
): Promise<CustomResourceResponse> => {
  log(event)

  const requestType = event.RequestType
  const props = event.ResourceProperties
  const { Resource: resource, DatabaseName: databaseName } = props
  const resourceId = props.ResourceId ?? ""

  if (!Object.values(RdsSqlResource).includes(resource)) {
    throw `Resource type '${resource}' not recognised.`
  }
  if (props.Resource === RdsSqlResource.GENERATED_PASSWORD) {
    return manageGeneratedPassword(event, props)
  }
  const sensitiveSql =
    props.Resource === RdsSqlResource.ROLE &&
    !!props.PasswordParameterName &&
    requestType !== "Delete"
  // Check if we're dealing with DSQL based on environment variables
  const dsqlEndpoint = process.env.DSQL_ENDPOINT
  const dsqlPort = process.env.DSQL_PORT

  let engine: string
  let secretValues: ConnectionSecret

  if (dsqlEndpoint) {
    // DSQL configuration - use environment variables
    log(`Using DSQL endpoint: ${dsqlEndpoint}`)
    engine = "dsql"
    secretValues = {
      host: dsqlEndpoint,
      port: parseInt(dsqlPort || "5432", 10),
      username: "admin", // DSQL always uses admin user
      dbname: "postgres",
    }
  } else {
    // Traditional RDS configuration - use secrets
    // Use SecretArn from event properties, fallback to environment variable
    const secretArn = event.ResourceProperties.SecretArn || process.env.SECRET_ARN
    if (!secretArn) {
      throw "SecretArn is required (not in event properties or environment)"
    }

    const command = new GetSecretValueCommand({
      SecretId: secretArn,
    })

    log(`Fetching secret ${secretArn}`)
    const secret: GetSecretValueCommandOutput = await backOff(
      async () => {
        try {
          const result = await secrets_client.send(command)
          return result
        } catch (e) {
          log("Error fetching secret %o", e)
          throw e
        }
      },
      {
        numOfAttempts: 10,
        startingDelay: 500,
      }
    )
    if (!secret.SecretString) {
      throw `No secret string in ${secretArn}`
    }
    secretValues = JSON.parse(secret.SecretString) as ConnectionSecret

    // Determine the database engine type
    engine = secretValues.engine || "postgresql" // Default to postgresql if not specified
  }

  const getRemainingTimeInMillis = context?.getRemainingTimeInMillis.bind(context)
  const dbEngine = createEngine(engine, getRemainingTimeInMillis)

  let database: string
  if (engine === "dsql") {
    // DSQL always uses 'postgres' database
    database = "postgres"
  } else if (resource === RdsSqlResource.ROLE) {
    database = secretValues.dbname
  } else {
    database = databaseName ?? secretValues.dbname // connect to given database if possible, else to database mentioned in secret
  }
  const config: EngineConnectionConfig = {
    host: secretValues.host,
    port: secretValues.port,
    user: secretValues.username,
    password: secretValues.password || "", // DSQL will generate token in engine
    database: database,
  }
  // Load session state before SQL is rendered. MySQL literal escaping depends on sql_mode.
  // prepare() and executeSQL() each open a new session as the same master user, so
  // both see the same global and user sql_mode. A session-only change between them
  // is not re-read.
  // Parameter password copies a secret to SSM and never opens a database connection.
  if (resource !== RdsSqlResource.PARAMETER_PASSWORD) {
    try {
      await dbEngine.prepare(config)
    } catch (error) {
      log("Error preparing database connection: %o", error)
      throw error
    }
  }

  let sql: string | string[] | undefined
  switch (requestType) {
    case "Create": {
      switch (resource) {
        case RdsSqlResource.DATABASE: {
          const databaseProps = toDatabaseEngineProps(event.ResourceProperties)
          // With ifNotExists, an existing database is adopted: only its owner is set.
          const exists = databaseProps.IfNotExists
            ? await dbEngine.databaseExists(resourceId, config)
            : false
          sql = dbEngine.createDatabase(resourceId, databaseProps, exists)
          break
        }
        case RdsSqlResource.ROLE:
          sql = await dbEngine.createRole(resourceId, toRoleEngineProps(event.ResourceProperties))
          break
        case RdsSqlResource.SCHEMA:
          sql = dbEngine.createSchema(resourceId, toSchemaEngineProps(event.ResourceProperties))
          break
        case RdsSqlResource.SQL:
          sql = dbEngine.createSql(resourceId, toSqlEngineProps(event.ResourceProperties))
          break
        case RdsSqlResource.IAM_GRANT: {
          const createIam = toIamGrantEngineProps(event.ResourceProperties)
          sql = dbEngine.createIamGrant(createIam.RoleName, createIam.ResourceArn)
          break
        }
        case RdsSqlResource.PARAMETER_PASSWORD:
          await handleParameterPassword(props, getRemainingTimeInMillis)
          break
      }
      break
    }
    case "Update": {
      const oldResourceId = (event as CloudFormationCustomResourceUpdateEvent).PhysicalResourceId
      switch (resource) {
        case RdsSqlResource.DATABASE: {
          const dbProps = toDatabaseEngineProps(event.ResourceProperties)
          sql = dbEngine.updateDatabase(resourceId, oldResourceId, {
            ...dbProps,
            MasterOwner: secretValues.username,
          })
          break
        }
        case RdsSqlResource.ROLE: {
          const updateEvent = event as CloudFormationCustomResourceUpdateEvent<ResourceProperties>
          sql = await dbEngine.updateRole(
            resourceId,
            oldResourceId,
            toRoleEngineProps(event.ResourceProperties),
            toRoleEngineProps(updateEvent.OldResourceProperties)
          )
          break
        }
        case RdsSqlResource.SCHEMA:
          sql = dbEngine.updateSchema(
            resourceId,
            oldResourceId,
            toSchemaEngineProps(event.ResourceProperties)
          )
          break
        case RdsSqlResource.SQL:
          sql = dbEngine.updateSql(
            resourceId,
            oldResourceId,
            toSqlEngineProps(event.ResourceProperties)
          )
          break
        case RdsSqlResource.IAM_GRANT: {
          const iamUpdateEvent =
            event as CloudFormationCustomResourceUpdateEvent<ResourceProperties>
          const newIam = toIamGrantEngineProps(event.ResourceProperties)
          const oldIam = toIamGrantEngineProps(iamUpdateEvent.OldResourceProperties)
          sql = dbEngine.updateIamGrant(
            newIam.RoleName,
            oldIam.RoleName,
            newIam.ResourceArn,
            oldIam.ResourceArn
          )
          break
        }
        case RdsSqlResource.PARAMETER_PASSWORD:
          await handleParameterPassword(props, getRemainingTimeInMillis)
          sql = undefined // No SQL to execute
          break
      }
      break
    }
    case "Delete": {
      switch (resource) {
        case RdsSqlResource.DATABASE:
          sql = dbEngine.deleteDatabase(resourceId, secretValues.username)
          break
        case RdsSqlResource.ROLE:
          sql = await dbEngine.deleteRole(resourceId, toRoleEngineProps(event.ResourceProperties))
          break
        case RdsSqlResource.SCHEMA:
          sql = dbEngine.deleteSchema(resourceId, toSchemaEngineProps(event.ResourceProperties))
          break
        case RdsSqlResource.SQL:
          sql = dbEngine.deleteSql(resourceId, toSqlEngineProps(event.ResourceProperties))
          break
        case RdsSqlResource.IAM_GRANT: {
          const delIam = toIamGrantEngineProps(event.ResourceProperties)
          sql = dbEngine.deleteIamGrant(delIam.RoleName, delIam.ResourceArn)
          break
        }
        case RdsSqlResource.PARAMETER_PASSWORD:
          await deleteParameterPassword(props)
          break
      }
      break
    }
  }

  if (sql) {
    try {
      await backOff(
        () =>
          sensitiveSql
            ? dbEngine.executeSQL(sql as string | string[], config, true)
            : dbEngine.executeSQL(sql as string | string[], config),
        {
          retry: sensitiveSql ? isConcurrentTupleChange : errorFilter,
          numOfAttempts: maxAttempts,
        }
      )
    } catch (error) {
      if (sensitiveSql) {
        // Driver errors can include the full SQL, including its password.
        throw new Error(`Database rejected the SSM password role operation for ${resourceId}`)
      }
      log("Error executing SQL: %o", error)
      throw error
    }
  }

  const response: CustomResourceResponse = {}
  // Except for the SQL resource, return the new resource id. This
  // will cause a delete to be sent for the old resource.
  if (resourceId) {
    // Return given resourceId
    response.PhysicalResourceId = resourceId
  } else {
    // For IAM grants, create a physical resource ID from role and hash of IAM arn
    if (resource === RdsSqlResource.IAM_GRANT) {
      const iamProps = toIamGrantEngineProps(event.ResourceProperties)
      const hash = crypto
        .createHash("sha256")
        .update(iamProps.ResourceArn)
        .digest("hex")
        .substring(0, 8)
      response.PhysicalResourceId = `${iamProps.RoleName}:${hash}`
    }
  }

  return response
}

// Custom error filter, mainly to retry role creation.
const errorFilter = (error: unknown, nextAttemptNumber: number) => {
  // Retry only if the error message includes "tuple concurrently"
  // This will cover concurrent updates and deletes
  const willRetry = isConcurrentTupleChange(error)
  log(
    "Encountered an error on attempt %d/%d retry=%s error=[%o]",
    nextAttemptNumber - 1,
    maxAttempts,
    willRetry,
    error
  )
  return willRetry
}

function isConcurrentTupleChange(error: unknown): boolean {
  return error instanceof Error && error.message.includes("tuple concurrently")
}

/**
 * Copy password generated in secret to our password parameter.
 */
async function handleParameterPassword(
  props: ParameterPasswordProperties,
  getRemainingTimeInMillis?: () => number
): Promise<void> {
  const secretArn = props.PasswordArn
  const parameterName = props.ParameterName

  const secretData = await readRolePasswordSecret(
    secrets_client,
    secretArn,
    getRemainingTimeInMillis
  )

  if (!secretData.SecretString) throw "No secret string for parameter"
  const secretObj = JSON.parse(secretData.SecretString)

  // Put the password in SSM – retry while IAM perms propagate
  const ssmClient = new SSMClient({})
  await backOff(
    () =>
      ssmClient.send(
        new PutParameterCommand({
          Name: parameterName,
          Value: secretObj.password,
          Type: "SecureString",
          Overwrite: true,
        })
      ),
    {
      numOfAttempts: maxAttempts,
      startingDelay: 1000,
    }
  )

  // Tag the parameter so that only parameters created by this construct can be deleted
  await ssmClient.send(
    new AddTagsToResourceCommand({
      ResourceType: "Parameter",
      ResourceId: parameterName,
      Tags: [{ Key: "created-by", Value: "cdk-rds-sql" }],
    })
  )
}

/**
 * Cleanup: remove generated password parameter.
 */
async function deleteParameterPassword(props: ParameterPasswordProperties): Promise<void> {
  const parameterName = props.ParameterName
  const ssmClient = new SSMClient({})
  await ssmClient.send(
    new DeleteParameterCommand({
      Name: parameterName,
    })
  )
}
