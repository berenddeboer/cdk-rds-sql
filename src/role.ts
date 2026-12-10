import { CustomResource, RemovalPolicy, Stack } from "aws-cdk-lib"
import * as iam from "aws-cdk-lib/aws-iam"
import type * as kms from "aws-cdk-lib/aws-kms"
import type { IDatabaseCluster, IDatabaseInstance } from "aws-cdk-lib/aws-rds"
import { type ISecret, Secret } from "aws-cdk-lib/aws-secretsmanager"
import * as ssm from "aws-cdk-lib/aws-ssm"
import { Construct } from "constructs"
import type { IDatabase } from "./database"
import { GENERATED_PASSWORD_OWNER_TAG, RdsSqlResource } from "./enum"
import { DatabaseEngine, type IProvider } from "./provider"
import { Role as CustomResourceRole } from "./role.custom-resource"

export interface RoleProps {
  /**
   * Provider.
   */
  readonly provider: IProvider

  /**
   * SQL.
   */
  readonly roleName: string

  /**
   * Optional database this user is expected to use.
   *
   * If the database exists, connect privileges are granted.
   *
   * Specify one of `database` or `databaseName`. This is the name
   * that will be stored in the role's secret as the database name to
   * use.
   */
  readonly database?: IDatabase

  /**
   * Optional database name this user is expected to use.
   *
   * If the database exists, connect privileges are granted.
   *
   * Specify one of `database` or `databaseName`. This is the name
   * that will be stored in the role's secret as the database name to
   * use.
   */
  readonly databaseName?: string

  /**
   * A new secret is created for this user.
   *
   * Optionally encrypt it with the given key.
   */
  readonly encryptionKey?: kms.IKey

  /**
   * A new secret is created for this user.
   *
   * Optionally add secret name to the secret.
   */
  readonly secretName?: string

  /**
   * Prefix for SSM parameters to store credentials in Parameter Store.
   * When defined, credentials will also be stored as parameters.
   *
   * The parameter names such as "password" is simply appended to
   * `parameterPrefix`, so make sure the prefix ends with a slash if
   *  you have your parameter names slash separated.
   *
   * The password parameter is refreshed when CloudFormation updates the
   * generated secret resource, unless `passwordStore` is `"ssm"`.
   *
   * @default - credentials are only stored in Secrets Manager
   */
  readonly parameterPrefix?: string

  /**
   * Generate and store the role password only in SSM Parameter Store.
   * Requires `parameterPrefix` and password authentication on PostgreSQL,
   * MySQL, or MariaDB. Uses the default Systems Manager KMS key.
   *
   * @default - store the password in Secrets Manager
   */
  readonly passwordStore?: string

  /**
   * Enable IAM authentication for this role.
   *
   * When enabled, the role will be created without a password and
   * configured for AWS IAM database authentication. No secret will
   * be created for this role.
   *
   * Note: For DSQL clusters, this property is ignored as DSQL always
   * uses IAM authentication.
   *
   * @default false - use password authentication
   */
  readonly enableIamAuth?: boolean

  /**
   * Maximum simultaneous connections for this MySQL/MariaDB user.
   *
   * When set, create and update run
   * `ALTER USER '<roleName>'@'%' WITH MAX_USER_CONNECTIONS <n>`.
   * A later change, including a smaller number, is applied on update.
   * `0` restores the server default (unlimited unless the global
   * `max_user_connections` is set).
   *
   * Omit the property to leave the user unlimited. Omitting it does not
   * clear a limit that was already applied; set `0` to do that.
   *
   * PostgreSQL and DSQL do not support this property and throw if it is set.
   *
   * @default undefined - no connection limit is applied
   */
  readonly maxUserConnections?: number

  /**
   * Adopt the role if it already exists, instead of failing to create it.
   *
   * Use this to bring a role that already exists in the database under
   * this resource, for example when it moves to another stack and the
   * old resource was retained. On create, PostgreSQL then checks
   * `pg_roles` first: a missing role is created as usual, an existing
   * one is altered to `login` and, for password authentication, given
   * the password of this role's secret. Grants are applied either way.
   * MySQL already creates users with `IF NOT EXISTS`, so this changes
   * nothing there. DSQL does not support this property and throws if it
   * is set.
   *
   * Only create is affected: update and delete behave as before, so
   * deleting the resource still drops the role unless its removal
   * policy retains it.
   *
   * @default false - creating a role that already exists fails
   */
  readonly ifNotExists?: boolean
}

// Private Parameters construct (not exported)
class Parameters extends Construct {
  constructor(
    scope: Construct,
    id: string,
    props: {
      provider: IProvider
      secretArn: string
      parameterPrefix: string
      passwordArn?: string
      passwordSecret?: Secret
      passwordSyncTrigger?: Record<string, unknown>
      providerServiceToken: string
      paramData: Record<string, string | number>
    }
  ) {
    super(scope, id)

    // Create parameters for each key-value pair
    Object.entries(props.paramData).forEach(([key, value]) => {
      if (value !== undefined) {
        new ssm.StringParameter(this, `Parameter-${key}`, {
          parameterName: `${props.parameterPrefix}${key}`,
          stringValue: value.toString(),
        })
      }
    })

    // For password, use the existing provider to store it in SSM
    // Skip password parameter for IAM auth roles (no passwordArn)
    if (props.passwordArn) {
      const passwordParameterName = `${props.parameterPrefix}password`
      const password_parameter = new CustomResource(this, "PasswordParameter", {
        serviceToken: props.providerServiceToken,
        properties: {
          SecretArn: props.secretArn,
          Resource: RdsSqlResource.PARAMETER_PASSWORD,
          PasswordArn: props.passwordArn,
          ParameterName: passwordParameterName,
          SyncTrigger: props.passwordSyncTrigger,
        },
      })
      password_parameter.node.addDependency(props.provider)
      if (props.passwordSecret) {
        password_parameter.node.addDependency(props.passwordSecret)
      }

      const paramArn = `arn:${Stack.of(this).partition}:ssm:${Stack.of(this).region}:${
        Stack.of(this).account
      }:parameter${passwordParameterName.startsWith("/") ? "" : "/"}${passwordParameterName}`

      props.provider.handler.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["ssm:PutParameter", "ssm:AddTagsToResource", "ssm:GetParameters"],
          resources: [paramArn],
        })
      )
    }
  }
}

export class Role extends Construct {
  /**
   * The role name.
   */
  public readonly roleName: string

  /**
   * The generated secret containing connection information and password.
   *
   * This is only available when:
   * - The provider is not a DSQL cluster (DSQL uses IAM authentication)
   * - `enableIamAuth` is not set to `true`
   * - `passwordStore` is not `"ssm"`
   *
   * When using IAM authentication, no secret is created as the password
   * is generated dynamically using IAM credentials.
   */
  public readonly secret?: ISecret

  /**
   * The SecureString parameter reference when `passwordStore` is `"ssm"`.
   * Use its name for runtime lookups and `grantRead` to grant access.
   */
  public readonly passwordParameter?: ssm.IStringParameter

  constructor(scope: Construct, id: string, props: RoleProps) {
    const useSsm = props.passwordStore === "ssm"
    if (props.passwordStore !== undefined && !useSsm) {
      throw new Error('passwordStore must be "ssm" when specified')
    }
    if (useSsm) {
      if (props.provider.engine === DatabaseEngine.DSQL) {
        throw new Error('passwordStore "ssm" is not supported for DSQL roles')
      }
      if (props.enableIamAuth) {
        throw new Error('passwordStore "ssm" cannot be combined with enableIamAuth')
      }
      if (!props.parameterPrefix) {
        throw new Error('passwordStore "ssm" requires parameterPrefix')
      }
    }
    if (props.maxUserConnections !== undefined) {
      if (props.provider.engine !== DatabaseEngine.MYSQL) {
        throw new Error("maxUserConnections is only supported for MySQL/MariaDB roles")
      }
      if (!Number.isInteger(props.maxUserConnections) || props.maxUserConnections < 0) {
        throw new Error("maxUserConnections must be a non-negative integer")
      }
    }
    if (props.ifNotExists && props.provider.engine === DatabaseEngine.DSQL) {
      throw new Error("ifNotExists is not supported for DSQL roles")
    }
    if (props.provider.engine !== DatabaseEngine.DSQL) {
      if (props.database && props.databaseName) {
        throw "Specify either database or databaseName"
      }
      if (!props.database && !props.databaseName) {
        // If neither is specified, we might need a default or throw an error depending on desired behavior.
        // For now, let's assume it's allowed but the secret won't have a dbname.
        // If it should be required, uncomment the line below:
        throw "Specify either database or databaseName"
      }
    }
    super(scope, id)

    // Skip secret creation for DSQL (always uses IAM auth) or when enableIamAuth is true
    const useIamAuth = props.enableIamAuth || props.provider.engine === DatabaseEngine.DSQL
    let passwordSyncTrigger: Record<string, unknown> | undefined
    let passwordSecret: Secret | undefined
    let passwordParameterName: string | undefined

    // For non-DSQL providers, we need cluster info for secrets and/or parameters
    if (props.provider.engine !== DatabaseEngine.DSQL) {
      // For imported providers without cluster details, provide helpful error message
      if (!props.provider.cluster) {
        throw new Error(
          "Role creation requires cluster information. When importing a provider with " +
            "Provider.fromProviderAttributes(), include the 'cluster' property if you plan " +
            "to create new roles. Alternatively, use existing roles created with the original provider."
        )
      }

      // For RDS/Aurora clusters and instances, get endpoint details
      const isCluster = !!(props.provider.cluster as IDatabaseCluster).clusterEndpoint

      const host = isCluster
        ? (props.provider.cluster as IDatabaseCluster).clusterEndpoint.hostname
        : (props.provider.cluster as IDatabaseInstance).instanceEndpoint.hostname

      const port = isCluster
        ? (props.provider.cluster as IDatabaseCluster).clusterEndpoint.port
        : (props.provider.cluster as IDatabaseInstance).instanceEndpoint.port

      const identifier = isCluster
        ? (props.provider.cluster as IDatabaseCluster).clusterIdentifier
        : (props.provider.cluster as IDatabaseInstance).instanceIdentifier

      const databaseName = props.database ? props.database.databaseName : props.databaseName
      // Create secret only for password auth (not IAM auth)
      if (!useIamAuth && !useSsm) {
        const identifierKey = isCluster ? "dbClusterIdentifier" : "dbInstanceIdentifier"
        const secretTemplate = {
          [identifierKey]: identifier,
          engine: props.provider.engine,
          host: host,
          port: port,
          username: props.roleName,
          dbname: databaseName,
        }
        const generateSecretString = {
          passwordLength: 30, // Oracle password cannot have more than 30 characters
          secretStringTemplate: JSON.stringify(secretTemplate),
          generateStringKey: "password",
          excludeCharacters: " %+~`#$&*()|[]{}:;<>?!'/@\"\\",
        }
        passwordSyncTrigger = generateSecretString

        passwordSecret = new Secret(this, "Secret", {
          secretName: props.secretName,
          encryptionKey: props.encryptionKey,
          description: `Generated secret for ${props.provider.engine} role ${props.roleName}`,
          generateSecretString,
          removalPolicy: RemovalPolicy.DESTROY,
        })
        this.secret = passwordSecret
      }

      // Create Parameters if parameterPrefix is provided (for both password and IAM auth)
      if (props.parameterPrefix) {
        const identifierKey = isCluster ? "dbClusterIdentifier" : "dbInstanceIdentifier"
        const paramData: Record<string, string | number> = {
          [identifierKey]: identifier,
          engine: props.provider.engine,
          host: host,
          port: port,
          username: props.roleName,
        }
        if (databaseName) {
          paramData.dbname = databaseName
        }

        new Parameters(this, "Parameters", {
          secretArn: props.provider.secret?.secretArn || "",
          parameterPrefix: props.parameterPrefix,
          passwordArn: this.secret?.secretArn, // undefined for IAM auth - skips password param
          passwordSecret,
          passwordSyncTrigger,
          providerServiceToken: props.provider.serviceToken,
          provider: props.provider,
          paramData,
        })
        if (useSsm) {
          const name = `${props.parameterPrefix}password`
          this.passwordParameter = ssm.StringParameter.fromSecureStringParameterAttributes(
            this,
            "PasswordParameterReference",
            { parameterName: name }
          )
          passwordParameterName = this.createGeneratedPassword(
            props.provider,
            this.passwordParameter
          )
        }
      }
    }

    const role = new CustomResourceRole(this, "PostgresRole", {
      provider: props.provider,
      roleName: props.roleName,
      passwordArn: this.secret?.secretArn ?? "",
      passwordParameterName,
      database: props.database,
      databaseName: props.databaseName,
      enableIamAuth: useIamAuth,
      maxUserConnections: props.maxUserConnections,
      ifNotExists: props.ifNotExists,
    })

    if (this.secret) {
      role.node.addDependency(this.secret)
      this.secret.grantRead(props.provider.handler)
      if (this.secret.encryptionKey) {
        // It seems we need to grant explicit permission
        this.secret.encryptionKey.grantDecrypt(props.provider.handler)
      }
    }

    this.roleName = props.roleName
  }

  private createGeneratedPassword(provider: IProvider, parameter: ssm.IStringParameter): string {
    const resource = new CustomResource(this, "GeneratedPassword", {
      serviceToken: provider.serviceToken,
      properties: {
        Resource: RdsSqlResource.GENERATED_PASSWORD,
        ParameterName: parameter.parameterName,
      },
    })
    resource.node.addDependency(provider)
    // A dedicated policy stays attached until CloudFormation deletes the password
    // resource, including when rolling back an IAM-to-SSM update.
    if (provider.handler.role) {
      const policy = new iam.Policy(this, "GeneratedPasswordPolicy", {
        roles: [provider.handler.role],
        statements: [
          new iam.PolicyStatement({
            actions: [
              "ssm:PutParameter",
              "ssm:AddTagsToResource",
              "ssm:ListTagsForResource",
              "ssm:GetParameter",
            ],
            resources: [parameter.parameterArn],
          }),
          new iam.PolicyStatement({
            actions: ["ssm:DeleteParameter"],
            resources: [parameter.parameterArn],
            conditions: { Null: { [`aws:ResourceTag/${GENERATED_PASSWORD_OWNER_TAG}`]: "false" } },
          }),
        ],
      })
      resource.node.addDependency(policy)
    }
    // Ref resolves to the name only after the provider successfully stores it.
    return resource.ref
  }
}
