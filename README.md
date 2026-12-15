# About

This CDK construct library makes it possible to create databases,
schemas, and roles in an Aurora Serverless v2, RDS Database Cluster,
Database Instance, or AWS DSQL clusters. PostgreSQL, MySQL, and DSQL
databases are supported.

This construct library suits a range of deployments, including enterprise
environments that use isolated subnets.

<p align="left">
  <a href="https://github.com/semantic-release/semantic-release"><img src="https://img.shields.io/badge/semantic--release-angular-e10079?logo=semantic-release" alt=semantic-release: angular"></a>
  <a href="https://github.com/berenddeboer/cdk-rds-sql/actions/workflows/release.yml"><img src="https://github.com/berenddeboer/cdk-rds-sql/actions/workflows/release.yml/badge.svg" alt="Release badge"></a>
</p>

# Requirements

- CDK v2.
- Node.js 22.14 or newer for consumers, as declared in `package.json`'s `engines`.
  This is the library's supported minimum, independent of its development tools.

# Installation

### TypeScript / JavaScript

```sh
npm i cdk-rds-sql
```

<details>
<summary>Python (PyPI)</summary>

```sh
python -m pip install cdk-rds-sql
```

The Python module is `cdk_rds_sql`. The bindings also require Node.js.

</details>

<details>
<summary>.NET (NuGet)</summary>

```sh
dotnet add package BerenddeBoer.CdkRdsSql
```

The .NET namespace is `BerenddeBoer.CdkRdsSql`. The bindings also require Node.js.

</details>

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

By default, the provider's Lambda function runs in the VPC's private isolated
subnets. Your isolated network must have a VPC endpoint to AWS Secrets Manager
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

You can access the secret via `role.secret`. See also
[Troubleshoot role secret access](https://github.com/berenddeboer/cdk-rds-sql/blob/main/docs/credentials.md#troubleshoot-role-secret-access).

Instead of `databaseName` you can also specify `database` to reference
an existing database. The role will not be created until the database
has been created.

If you want to make the role the owner of a new database, just specify
the `databaseName` here, and create the database later.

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

### Copy role credentials to Parameter Store

Some Lambda constructs, including [Bref](https://bref.sh/), do not
support secrets out of the box. Use `parameterPrefix` to create SSM
parameters alongside the role's Secrets Manager secret. To store the
password in Parameter Store without creating a role secret, see
[SSM-only passwords](#ssm-only-passwords).

```ts
const role = new Role(this, "Role", {
  provider: provider,
  roleName: "myrole",
  databaseName: "mydb",
  parameterPrefix: "/my-app/",
})
```

With `parameterPrefix` alone, `/my-app/password` mirrors the password in
Secrets Manager. Other parameters include `/my-app/username`.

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

The provider and any application reading the parameters need network access to
Systems Manager. In isolated subnets, use a Systems Manager interface VPC
endpoint.

### SSM-only passwords

By default passwords are stored as AWS Secrets. For PostgreSQL, MySQL,
and MariaDB, set `passwordStore: "ssm"` with a `parameterPrefix` to
store the generated role password only as a Standard SecureString in
AWS Systems Manager Parameter Store. This avoids creating a Secrets
Manager secret for each role, which can save money as the number of
roles grows.

```ts
const role = new Role(this, "AppRole", {
  provider,
  roleName: "myrole",
  databaseName: "mydb",
  passwordStore: "ssm",
  parameterPrefix: "/my-app/",
})
```

The password is stored at `/my-app/password`. Use
`role.passwordParameter!.grantRead(appFunction)` to give your application
permission to read it with decryption at runtime.

The provider and your application both need network access to Systems Manager.
In isolated subnets, use a Systems Manager interface VPC endpoint.

See [Database credentials and connection troubleshooting](https://github.com/berenddeboer/cdk-rds-sql/blob/main/docs/credentials.md) for password
lifecycle details, Lambda examples, and migration steps.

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

The provider applies the limit automatically when the stack creates or updates
the role.

Omit `maxUserConnections` to leave the user unlimited, which is the
existing behaviour. Omitting it does not clear a limit that was already
applied; set `0` to restore the server default (unlimited unless the
global `max_user_connections` is set). PostgreSQL and DSQL throw if
this property is set.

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

On PostgreSQL, `ifNotExists` lets the stack take over an existing role
or database with the specified name. If none exists, the stack creates it.

- **Role:** The provider enables login and applies the configured grants.
  For a password-authenticated role, it replaces the existing password.
  Clients must switch to the newly configured credentials.
- **Database:** The provider keeps the existing database and its data,
  and sets its owner if you specify one.

DSQL roles do not support `ifNotExists`.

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

For databases that support plaintext connections, you can disable TLS as follows:

```ts
const provider = new Provider(this, "Provider", {
  vpc: vpc,
  instance: instance,
  secret: cluster.secret!,
  ssl: false, // default is true
})
```

See also [MySQL connections without TLS](https://github.com/berenddeboer/cdk-rds-sql/blob/main/docs/credentials.md#mysql-connections-without-tls).

# Working on this code

See [CONTRIBUTION.md](https://github.com/berenddeboer/cdk-rds-sql/blob/main/CONTRIBUTION.md) for development and testing instructions.

# To do

- Update role: will not revoke connect to previous database if database name has changed.
