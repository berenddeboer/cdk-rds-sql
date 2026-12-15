# About

This CDK construct library makes it possible to create databases,
schemas, and roles in an Aurora Serverless v2, RDS Database Cluster,
Database Instance, or AWS DSQL clusters. PostgreSQL, MySQL, and DSQL
databases are supported.

This construct library is intended to be used in enterprise
environments, and works in isolated subnets.

<p align="left">
  <a href="https://github.com/semantic-release/semantic-release"><img src="https://img.shields.io/badge/semantic--release-angular-e10079?logo=semantic-release" alt=semantic-release: angular"></a>
  <a href="https://github.com/berenddeboer/cdk-rds-sql/actions/workflows/release.yml"><img src="https://github.com/berenddeboer/cdk-rds-sql/actions/workflows/release.yml/badge.svg" alt="Release badge"></a>
</p>

# Requirements

- CDK v2.
- Node.js 22.14 or newer for consumers, as declared in `package.json`'s `engines`.
  This is the library's supported minimum, independent of its development tools.

# Installation

     npm i cdk-rds-sql

For .NET (available from the first NuGet release):

```sh
dotnet add package BerenddeBoer.CdkRdsSql
```

The .NET namespace is `BerenddeBoer.CdkRdsSql`. Node.js is also required
when using the .NET bindings.

# Usage

## Provider

First setup your VPC and create your cluster:

```ts
import { Duration, RemovalPolicy } from "aws-cdk-lib"
import * as ec2 from "aws-cdk-lib/aws-ec2"
import * as rds from "aws-cdk-lib/aws-rds"

const vpc = ec2.Vpc.fromLookup(this, "Vpc", {
  vpcId: this.node.tryGetContext("vpc-id"),
})

const cluster = new rds.ServerlessCluster(this, "Cluster", {
  vpc: vpc,
  vpcSubnets: {
    subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
  },
  engine: rds.DatabaseClusterEngine.AURORA_POSTGRESQL,
  parameterGroup: rds.ParameterGroup.fromParameterGroupName(
    this,
    "ParameterGroup",
    "default.aurora-postgresql11"
  ),
  removalPolicy: RemovalPolicy.DESTROY,
  scaling: {
    autoPause: Duration.minutes(60),
    minCapacity: rds.AuroraCapacityUnit.ACU_2,
    maxCapacity: rds.AuroraCapacityUnit.ACU_2,
  },
})
```

Then create a provider which will connect to your database. For a cluster:

```ts
import { Provider } from "cdk-rds-sql"

const provider = new Provider(this, "Provider", {
  vpc: vpc,
  cluster: cluster,
  secret: cluster.secret!,
})
```

For an instance:

```ts
import { Provider } from "cdk-rds-sql"

const provider = new Provider(this, "Provider", {
  vpc: vpc,
  instance: instance,
  secret: cluster.secret!,
})
```

The provider will setup a lambda, which normally lives in the same VPC
as the database. You can give a different VPC, as long as that VPC has
access to the VPC of the database. Only the provider lambda will talk
to your database.

The provider will by default use the private isolated subnet of the
VPC. Your isolated network must have a VPC endpoint to AWS Secrets Manager
and possibly KMS as well. If you want to use a subnet with egress
access in case you have no such VPC endpoints, specify the subnet as
follows:

```ts
import { Provider } from "cdk-rds-sql"

const provider = new Provider(this, "Provider", {
  vpc: vpc,
  vpcSubnets: {
    subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
  },
  cluster: cluster,
  secret: cluster.secret!,
})
```

## Roles

Create a postgres role (or mysql user) for a cluster as follows:

```ts
import { Role } from "cdk-rds-sql"

const role = new Role(this, "Role", {
  provider: provider,
  roleName: "myrole",
  databaseName: "mydb",
})
```

This will automatically create a secret just like `ServerlessCluster`
does, with all the connection info needed for this user. It's secret
value is a JSON like:

```json
{
  "dbClusterIdentifier": "teststack-clustereb1186t9-sh4wpqfdyfvu",
  "password": "very-long-and-boring",
  "dbname": "mydb",
  "engine": "postgres",
  "port": 5432,
  "host": "teststack-clustereb1186t9-sh4wpqfdyfvu.cluster-cgudolabssna.us-east-1.rds.amazonaws.com",
  "username": "myrole"
}
```

You can access the secret via `role.secret`.

The provider briefly retries role-secret `AccessDeniedException` errors to allow
new IAM grants to propagate, including when copying the password to SSM. A
persistent denial still fails the deployment after the retry window. If it
persists, check that the provider's Lambda execution role can read the secret
and, when a customer-managed KMS key is used, decrypt it.

Instead of `databaseName` you can also specify `database` to reference
an existing database. The role will not be created until the database
has been created.

If you want to make the role the owner of a new database, just specify
the `databaseName` here, and create the database later.

### Connection limit (MySQL/MariaDB)

Cap how many connections a MySQL or MariaDB user may open:

```ts
const role = new Role(this, "Role", {
  provider: provider,
  roleName: "myrole",
  databaseName: "mydb",
  maxUserConnections: 5,
})
```

Create and update then run:

```sql
ALTER USER 'myrole'@'%' WITH MAX_USER_CONNECTIONS 5
```

Omit `maxUserConnections` to leave the user unlimited, which is the
existing behaviour. Omitting it does not clear a limit that was already
applied; set `0` to restore the server default (unlimited unless the
global `max_user_connections` is set). PostgreSQL and DSQL throw if
this property is set.

### IAM Authentication

Instead of password-based authentication, you can create roles that
use AWS IAM database authentication. This eliminates the need to store
database passwords and provides enhanced security through AWS IAM
policies.

```ts
import { Role } from "cdk-rds-sql"

const iamRole = new Role(this, "IamRole", {
  provider: provider,
  roleName: "myiamrole",
  databaseName: "mydb",
  enableIamAuth: true,
})
```

When `enableIamAuth` is set to `true`:

- **No secret is created** - the `role.secret` property will be `undefined`
- The database role is created without a password
- Your application must generate an IAM authentication token at runtime

This is the same behavior as DSQL clusters, which always use IAM authentication.

**Requirements for IAM Authentication:**

- SSL connections are required (enabled by default in this library)
- Your application must have IAM permissions to connect to the database
- The database user/role name must match the IAM identity

**IAM Policy Example:**

Your application will need an IAM policy like this to connect:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["rds-db:connect"],
      "Resource": [
        "arn:aws:rds-db:region:account-id:dbuser:cluster-resource-id/myiamrole"
      ]
    }
  ]
}
```

**Generating an IAM Authentication Token:**

At runtime, your application needs to generate an authentication token
using the AWS SDK. Here's an example using the AWS SDK for JavaScript:

```ts
import { Signer } from "@aws-sdk/rds-signer"
import { Client } from "pg"

const signer = new Signer({
  hostname: "your-cluster.cluster-xxxxx.us-east-1.rds.amazonaws.com",
  port: 5432,
  username: "myiamrole",
  region: "us-east-1",
})

const token = await signer.getAuthToken()

const client = new Client({
  host: "your-cluster.cluster-xxxxx.us-east-1.rds.amazonaws.com",
  port: 5432,
  user: "myiamrole",
  database: "mydb",
  password: token,
  ssl: { rejectUnauthorized: true },
})

await client.connect()
```

Both PostgreSQL and MySQL databases support IAM authentication. For more details, see the [AWS RDS IAM Database Authentication documentation](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.IAMDBAuth.html).

### SSM-only passwords

Use `passwordStore: "ssm"` to generate a password at deployment and store it as
a Standard SecureString in Systems Manager Parameter Store. This works with
PostgreSQL, MySQL, and MariaDB and creates no per-role Secrets Manager secret.
The provider still uses its own admin credential.

```ts
const role = new Role(this, "AppRole", {
  provider,
  roleName: "myrole",
  databaseName: "mydb",
  enableIamAuth: false,
  passwordStore: "ssm",
  parameterPrefix: "/my-app/",
})
```

Changing `parameterPrefix` on an existing SSM-only role fails the stack
update. Use a path without an existing password parameter or Secrets Manager
mirror. The provider writes `/my-app/password` once and reuses it on
subsequent deployments. `role.passwordParameter` exposes its name and
`grantRead`; the application reads the value at runtime. Other connection
metadata continues to use the same prefix layout.

Ownership is tied to the stack and the password resource's logical ID.
Moving or renaming the role construct can change that ID; a replacement
cannot adopt the old parameter at the same path. There is no automatic
password rotation. Generating a new password requires replacing the
password resource and coordinating the change with clients.

Keep the provider's SSM permissions and network access in place through
stack deletion. If the provider cannot check ownership or delete its
parameter, cleanup fails and CloudFormation can report `DELETE_FAILED`.
Restore access before retrying the deletion.

On MySQL, the provider suppresses logging of the statement that sets the
password. MySQL normally redacts passwords from those statements in its
query log. Keep raw statement logging disabled on the server to preserve
that redaction.

**Bref:** Install `bref/secrets-loader` (`composer require bref/secrets-loader`)
and set `DB_PASSWORD=bref-ssm:/my-app/password` on the function. Grant its
execution role read access with `role.passwordParameter!.grantRead(appFunction)`.

**Plain Lambda:** Pass the name in the environment and grant the function read access:

```ts
const parameter = role.passwordParameter!
appFunction.addEnvironment("DB_PASSWORD_PARAMETER", parameter.parameterName)
parameter.grantRead(appFunction)
```

Read it with decryption when opening a connection:

```ts
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm"

const ssm = new SSMClient({})

async function readDatabasePassword(): Promise<string> {
  const { Parameter } = await ssm.send(new GetParameterCommand({
    Name: process.env.DB_PASSWORD_PARAMETER!,
    WithDecryption: true,
  }))
  if (!Parameter?.Value) throw new Error("Database password parameter is empty")
  return Parameter.Value
}
```

Both the provider and application functions need network access to SSM, for
example through an SSM interface VPC endpoint in isolated subnets. The
application also needs network access to the database. SSM-only passwords use
the default AWS-managed Systems Manager key. For parameters encrypted with a
customer-managed key, readers also need `kms:Decrypt` on that key. If you use
an imported provider, give its execution role `ssm:PutParameter`,
`ssm:AddTagsToResource`, `ssm:ListTagsForResource`, `ssm:GetParameter`, and
`ssm:DeleteParameter` for the password path.

#### Cut over an existing IAM role

1. Deploy the library upgrade while the role still uses IAM, so rollback can
   use the updated provider. Keep instance- or cluster-level IAM authentication
   enabled.
2. Keep the same construct ID and database username. Deploy the role with
   `enableIamAuth: false`, `passwordStore: "ssm"`, and the prefix. Deploy the
   Lambda configuration and code that read the password instead of generating
   an IAM token. This is a non-rolling cutover: new connections can fail
   briefly while the role and application switch.
3. Open a fresh password-authenticated connection as the same username and
   run a query requiring one of its existing grants. To confirm the password
   was not rewritten, compare `aws ssm get-parameter --name /my-app/password
   --query Parameter.Version --output text` before and after a redeploy.
4. Disable instance- or cluster-level IAM authentication only after verifying
   the password connection and confirming no other clients need IAM.

### MySQL support

In MySQL users are created with '%' as value for the host. It is hard
to do this better:

- Determine the CIDR blocks used by a VPC is not trivial.
- For imported VPCs you cannot specify the IPv6 CIDR.
- CIDRs might change without the system knowing, meaning applications
  could lose access to the database at random times, such as when a
  container is restarted.

## Database

Create a database as follows:

```ts
import { Database } from "cdk-rds-sql"

const database = new Database(this, "Database", {
  provider: provider,
  databaseName: "mydb",
})
```

You can provide an owner, which makes it easy to create database owned
by a new user:

```ts
const database = new Database(this, "Database", {
  provider: provider,
  databaseName: "mydb",
  owner: role,
})
```

## Adopting existing roles and databases

A role or database that already exists makes `Role` and `Database`
fail on create. Set `ifNotExists` to adopt it instead, for example when
it moves to another stack and the old resource was retained:

```ts
const role = new Role(this, "Role", {
  provider: provider,
  roleName: "myrole",
  databaseName: "mydb",
  ifNotExists: true,
})

const database = new Database(this, "Database", {
  provider: provider,
  databaseName: "mydb",
  owner: role,
  ifNotExists: true,
})
```

On PostgreSQL, a missing role or database is created as usual. An
existing role is altered to `login`, and with password authentication
it is given the password of the role's new secret. An existing database
only has its owner set. Grants are applied either way. MySQL already
creates users and databases with `IF NOT EXISTS`, so the property
changes nothing there. DSQL roles do not support it.

Adopting a password-authenticated role replaces its existing password.
Clients using the old credentials will need to switch to the new secret.

Only create changes: deleting the resource still drops the role or
database. To move one between stacks without dropping it, first deploy
the old resource with `RemovalPolicy.RETAIN`, then remove it and add
the new one with `ifNotExists`.

For adopted resources that should survive stack deletion, also apply
`RemovalPolicy.RETAIN` to the new `Role` and `Database` constructs.

On PostgreSQL, the existence check and creation can race with another
creator for both roles and databases. The role's `DO` block does not
serialize concurrent requests. Avoid concurrently creating the same
role or database from multiple stacks.

## Schema

Create a schema in the default database as follows:

```ts
import { Schema } from "cdk-rds-sql"

new Schema(this, "Schema", {
  provider: provider,
  schemaName: "myschema",
})
```

Or in another database:

```ts
const database = new Database(this, "Database", {
  provider: provider,
  databaseName: "mydb",
})

new Schema(this, "Schema", {
  provider: provider,
  schemaName: "myschema",
  databaseName: database.databaseName,
})
```

One may need a role permitted for using schema:

```ts
new Schema(this, "Schema", {
  provider: provider,
  schemaName: "myschema",
  databaseName: database.databaseName,
  role: role,
})
```

## Sql

You can insert arbitrary SQL into your database with the `Sql` construct:

```ts
import { Sql } from "cdk-rds-sql"

const sql = new Sql(this, "Sql", {
  provider: provider,
  database: database,
  statement: "create table t (i int)",
})
```

Create a table if it does not exist, and grant a role privileges:

```ts
const sql = new Sql(this, "Sql", {
  provider: provider,
  database: database,
  statement: `
create table if not exists t (i int);
grant select on t to myrole;
`,
})
```

Rollback sql on stack deletion:

```ts
const sql = new Sql(this, "Sql", {
  provider: provider,
  database: database,
  statement: `
create table if not exists t (i int);
grant select on t to myrole;
`,
  rollback: `
DO $$BEGIN
  IF EXISTS (select from pg_database WHERE datname = 't') THEN
    IF EXISTS (select from pg_catalog.pg_roles WHERE rolname = 'myrole') THEN
      revoke select t from myrole;
    END IF;
    drop table t;
  END IF;
END$$;
`,
})
```

Note that there is no synchronisation between various `Sql`
constructs, in particular the order in your code does not determine
the order in which your SQL is executed. This happens in parallel,
unless you specify an explicit dependency via `sql.node.addDepency()`.

There are a lot of concerns when using `Sql`:

- When you update your Sql, your previous Sql is not "rolled back",
  the new Sql is simply executed again.
- When you delete your `Sql` construct the rollback is executed if specified
- When permission are granted via `Sql` they must be removed via
  rollback to succesfully remove the role
- Currently the `Sql` constructs has less than 5 minutes to execute
  its work.
- It is unknown how large your SQL can be.

# Parameters

Some lambda constructs, in particular [Bref](https://bref.sh/), do not
support secrets out of the box. Use the `parameterPrefix` property to
create SSM parameters in addition to a secret:

```ts
const role = new Role(this, "Role", {
  provider: provider,
  roleName: "myrole",
  databaseName: "mydb",
  parameterPrefix: "/my-app/",
})
```

This will create `/my-app/username`, `/my-app/password` and such.

To access parameters you will need IAM permissions such as:

```ts
initialPolicy: [
  new iam.PolicyStatement({
	actions: ["ssm:GetParameter", "ssm:GetParameters"],
	resources: [
	  // Grant access to all parameters under the base path
	  `arn:aws:ssm:${this.region}:${this.account}:parameter/my-app/*`,
	],
	effect: iam.Effect.ALLOW,
  })
],
```

Note that your VPC will need an SSM Parameters interface endpoint to support this.

# AWS DSQL Support

This construct also supports AWS DSQL. DSQL is a great number of
limitations around it's postgresql support, so there is some learing
curve. This library supports creating roles, schemas, and executing
SQL on DSQL clusters. Creating databases is not supported by DSQL.

## DSQL Provider Setup

DSQL clusters don't require a VPC or secrets since they use IAM authentication:

```ts
import * as dsql from "aws-cdk-lib/aws-dsql"
import { Provider } from "cdk-rds-sql"

const dsqlCluster = new dsql.CfnCluster(this, "DsqlCluster", {
  deletionProtectionEnabled: false,
})

const provider = new Provider(this, "Provider", {
  cluster: dsqlCluster,
  // No VPC or secret needed for DSQL
})
```

You can access DSQL from within a VPC, but cdk-rds-sql has not been
specifically tested with that scenario.

## DSQL Roles

DSQL always uses IAM authentication, so the `enableIamAuth` property is ignored:

```ts
import { Role } from "cdk-rds-sql"

const role = new Role(this, "Role", {
  provider: provider,
  roleName: "myrole",
})
```

## Using DSQL

Connecting to DSQL requires a couple of things:

1. Your IAM role needs the `dsql:DbConnect` IAM permission to connect to the cluster.
2. You probably want a normal postgres role (not "admin") to use from your apps.
3. Your IAM role needs to be connected to your postgres role: use the `IamGrant` construct for that:

   ```ts
   new IamGrant(this, "LambdaIamGrant", {
     provider: provider,
     roleName: role.roleName,
     resourceArn: queryLambda.role!.roleArn,
   })
   ```

4. From your code use the Dsql signer to create the password:

   ```ts
   import { DsqlSigner } from "@aws-sdk/dsql-signer"
   import { Client } from "pg"

   const region =
     process.env["AWS_REGION"] || process.env["AWS_DEFAULT_REGION"] || "us-west-2"

   // Generate DSQL auth token using AWS SDK
   const signer = new DsqlSigner({
     hostname: host,
     region,
   })

   const authToken = await signer.getDbConnectAuthToken()

   const client = new Client({
     host,
     port: 5432,
     user: dbUser,
     database: dbName,
     password: authToken,
     ssl: { rejectUnauthorized: true },
   })

   await client.connect()
   ```

# IPv6

If you use the provider in an IPv6 subnet you probably need these settings:

```ts
import { Provider } from "cdk-rds-sql"

const provider = new Provider(this, "Provider", {
  ...
  functionProps: {
	ipv6AllowedForDualStack: true,
	allowAllIpv6Outbound: true,
  },
}
```

# Disabling SSL

RDS connections use TLS by default.

**MySQL 8 compatibility:** Upgrading to `mysql2` 3.26.6 can break connections
that set `ssl: false`. When `caching_sha2_password` requires full authentication
(for example, after a server restart), the driver refuses to fetch an untrusted
RSA key over a plaintext connection. Remove `ssl: false` to use TLS.

For databases that support plaintext connections, you can disable TLS as follows:

```ts
const provider = new Provider(this, "Provider", {
  vpc: vpc,
  instance: instance,
  secret: cluster.secret!,
  ssl: false, // default is true
})
```

# Working on this code

This code is managed by [projen](https://github.com/projen/projen).
[mise](https://mise.jdx.dev/) installs Node 24, pnpm 12, and
[hk](https://hk.jdx.dev/) for Git hooks. Biome handles formatting and linting.

Development and CI use Node 24. Testcontainers is a development-only dependency;
its dependency tree requires newer APIs than the consumer minimum of Node 22.14.

After cloning:

```sh
mise trust
mise install
mise run setup
```

When migrating an existing clone, replace the old pre-commit hooks with
`mise exec -- hk install --mise --force`.

After editing `.projenrc.ts`, run `pnpm exec projen` and commit the generated
changes. CI reports generated-file drift and fails the build instead of
pushing fixes to your branch.

Run all checks with `mise run check`, or format and lint with
`pnpm exec projen biome`. Tests require Docker. TypeScript stays on the
6.0 release line supported by jsii 6.0.

The pre-commit hook runs the full build, tests, and packaging, so Docker must
be running. When `VPC_ID` is set, changes under `src/` also run CDK synthesis
against that VPC; this requires AWS credentials. Unset `VPC_ID` to skip synthesis.

The development tsconfig uses `node16` module resolution, including package
exports. Jest tasks enable Node's VM module support for native dynamic imports
such as the MySQL driver import.

## Testing

Test code via projen with:

    pnpm exec projen test

Tests do not update snapshots automatically. To intentionally refresh them, run
`pnpm exec projen test:update` and review the snapshot diff.

You can run the PostgreSQL sample stack with:

    pnpm exec projen integ:deploy:postgresql:serverless

If you want to use an existing vpc:

    pnpm exec cdk deploy --context vpc-id=vpc-0123456789 TestRdsSqlServerlessV2Stack

You can also test DSQL support with:

    pnpm exec projen integ:deploy:dsql

# To do

- Update role: will not revoke connect to previous database if database name has changed.
