# Database credentials and connection troubleshooting

## SSM-only password lifecycle

These examples use a role configured with `passwordStore: "ssm"` and
`parameterPrefix: "/my-app/"`.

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

## Read the password in Lambda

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

## Cut over an existing IAM role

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

## Troubleshoot role secret access

The provider briefly retries role-secret `AccessDeniedException` errors to allow
new IAM grants to propagate, including when copying the password to SSM. A
persistent denial still fails the deployment after the retry window. If it
persists, check that the provider's Lambda execution role can read the secret
and, when a customer-managed KMS key is used, decrypt it.

## MySQL connections without TLS

**MySQL 8 compatibility:** Upgrading to `mysql2` 3.26.6 can break connections
that set `ssl: false`. When `caching_sha2_password` requires full authentication
(for example, after a server restart), the driver refuses to fetch an untrusted
RSA key over a plaintext connection. Remove `ssl: false` to use TLS.
