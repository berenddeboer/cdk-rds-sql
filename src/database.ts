import { CustomResource } from "aws-cdk-lib"
import { Construct } from "constructs"
import { RdsSqlResource } from "./enum"
import { DatabaseEngine, type IProvider } from "./provider"
import type { Role } from "./role"

interface DatabaseAttributes {
  /**
   * Name of database to create.
   */
  readonly databaseName: string

  /**
   * Optional database owner.
   */
  readonly owner?: Role
}

export interface DatabaseProps extends DatabaseAttributes {
  /**
   * Provider.
   */
  readonly provider: IProvider

  /**
   * Adopt the database if it already exists, instead of failing to create it.
   *
   * Use this to bring a database that already exists under this
   * resource, for example when it moves to another stack and the old
   * resource was retained. On create, PostgreSQL then checks
   * `pg_database` first: a missing database is created as usual, and an
   * existing one only has its owner set. MySQL already creates databases
   * with `IF NOT EXISTS`, so this changes nothing there.
   *
   * Only create is affected: update and delete behave as before, so
   * deleting the resource still drops the database unless its removal
   * policy retains it.
   *
   * @default false - creating a database that already exists fails
   */
  readonly ifNotExists?: boolean
}

export interface IDatabase {
  readonly databaseName: string
}

class ImportedDatabase extends Construct implements IDatabase {
  public readonly databaseName: string

  constructor(scope: Construct, id: string, props: DatabaseAttributes) {
    super(scope, id)
    this.databaseName = props.databaseName
  }
}

export class Database extends CustomResource implements IDatabase {
  /**
   * Return a Database based upon name only. Use for importing existing databases.
   */
  static fromDatabaseName(scope: Construct, id: string, databaseName: string): IDatabase {
    return new ImportedDatabase(scope, id, {
      databaseName: databaseName,
    })
  }

  public readonly databaseName: string

  constructor(scope: Construct, id: string, props: DatabaseProps) {
    // Check if using DSQL provider and forbid database creation
    if (props.provider.engine === DatabaseEngine.DSQL) {
      throw new Error(
        "Database creation is not supported with DSQL. DSQL always uses 'postgres' database."
      )
    }

    super(scope, id, {
      serviceToken: props.provider.serviceToken,
      properties: {
        Resource: RdsSqlResource.DATABASE,
        ResourceId: props.databaseName,
        ...(props.provider.secret ? { SecretArn: props.provider.secret.secretArn } : {}),
        Owner: props.owner?.roleName,
        ...(props.ifNotExists ? { IfNotExists: true } : {}),
      },
    })
    this.node.addDependency(props.provider)
    this.databaseName = props.databaseName
    if (props.owner) {
      this.node.addDependency(props.owner)
    }
  }
}
