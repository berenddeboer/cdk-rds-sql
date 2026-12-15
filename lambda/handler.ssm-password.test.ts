import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager"
import {
  DeleteParameterCommand,
  GetParameterCommand,
  ListTagsForResourceCommand,
  PutParameterCommand,
  SSMClient,
  type Tag,
} from "@aws-sdk/client-ssm"
import { createConnection } from "mysql2/promise"
import { Client } from "pg"
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers"
import { RdsSqlResource } from "../src/enum"
import { handler } from "./handler"
import { type MysqlTestTls, mysqlTestTls } from "./mysql-test-tls"
import { createRequest, deleteRequest, updateRequest } from "./util"

const name = "/app/password"
const username = "application"
const createPassword = {
  ...createRequest(RdsSqlResource.GENERATED_PASSWORD, "", { ParameterName: name }),
  StackId: "application-stack",
  LogicalResourceId: "RoleGeneratedPassword",
}
const updatePassword = {
  ...updateRequest(RdsSqlResource.GENERATED_PASSWORD, name, "", { ParameterName: name }),
  StackId: createPassword.StackId,
  LogicalResourceId: createPassword.LogicalResourceId,
}
const deletePassword = {
  ...deleteRequest(RdsSqlResource.GENERATED_PASSWORD, name, { ParameterName: name }),
  StackId: createPassword.StackId,
  LogicalResourceId: createPassword.LogicalResourceId,
}

// Model SSM's create-only write, ownership tags, and version increments. The
// integration cases below use real databases and the password written here.
let stored: { Value: string; Tags: Tag[]; Version: number } | undefined
const sendSsm = jest.spyOn(SSMClient.prototype, "send")
const sendSecrets = jest.spyOn(SecretsManagerClient.prototype, "send")

beforeEach(() => {
  stored = undefined
  sendSsm.mockClear().mockImplementation(async (command: unknown) => {
    if (command instanceof PutParameterCommand) {
      expect(command.input).toMatchObject({
        Name: name,
        Tier: "Standard",
        Type: "SecureString",
        Overwrite: false,
      })
      const { Tags, Value } = command.input
      if (!Value || Tags?.length !== 1) throw new Error("Expected password and owner tag")
      if (stored) throw { name: "ParameterAlreadyExists" }
      stored = {
        Value,
        Tags,
        Version: 1,
      }
      return { Version: stored.Version }
    }
    if (command instanceof ListTagsForResourceCommand) {
      expect(command.input).toEqual({ ResourceId: name, ResourceType: "Parameter" })
      if (!stored) throw { name: "InvalidResourceId" }
      return { TagList: stored.Tags }
    }
    if (command instanceof DeleteParameterCommand) {
      expect(command.input.Name).toBe(name)
      if (!stored) throw { name: "ParameterNotFound" }
      stored = undefined
      return {}
    }
    if (command instanceof GetParameterCommand) {
      expect(command.input).toEqual({ Name: name, WithDecryption: true })
      if (!stored) throw { name: "ParameterNotFound" }
      return { Parameter: { ...stored, Type: "SecureString" } }
    }
    throw new Error("Unexpected SSM command")
  })
})

test("retrying a successful write and updating the password resource preserve its value and version", async () => {
  const response = { PhysicalResourceId: name }
  expect(await handler(createPassword)).toEqual(response)
  const original = stored
  expect(original?.Value).toMatch(/^Aa1![a-z0-9_-]{32}$/i)
  expect(await handler({ ...createPassword, RequestId: "retry" })).toEqual(response)
  expect(await handler(updatePassword)).toEqual(response)
  expect(stored).toEqual(original)
  expect(stored?.Version).toBe(1)

  await handler(deletePassword)
  await handler(deletePassword)
  expect(stored).toBeUndefined()
  await expect(handler(updatePassword)).rejects.toThrow(`password parameter ${name} is missing`)
})

test.each([{ StackId: "other-stack" }, { LogicalResourceId: "OtherRoleGeneratedPassword" }])(
  "a collision with a different owner (%j) is neither adopted nor deleted",
  async (identity) => {
    await handler({ ...createPassword, ...identity })
    const original = stored
    await expect(handler(createPassword)).rejects.toThrow("already exists and is not owned")
    await handler(deletePassword)
    expect(stored).toEqual(original)
  }
)

test("a collision with the legacy mirror is neither adopted nor deleted", async () => {
  const mirror = {
    Value: "mirror-password",
    Version: 2,
    Tags: [{ Key: "created-by", Value: "cdk-rds-sql" }],
  }
  stored = mirror
  await expect(handler(createPassword)).rejects.toThrow("already exists and is not owned")
  await handler(deletePassword)
  expect(stored).toEqual(mirror)
})

test("delete fails closed if the provider cannot read ownership tags", async () => {
  await handler(createPassword)
  const original = stored
  jest.useFakeTimers()
  try {
    sendSsm.mockClear().mockImplementation(async () => {
      throw { name: "AccessDeniedException" }
    })
    const deletion = expect(handler(deletePassword)).rejects.toThrow(
      `Cannot check ownership of SSM password parameter ${name}`
    )
    await jest.runAllTimersAsync()
    await deletion
    expect(
      sendSsm.mock.calls.every(([command]) => command instanceof ListTagsForResourceCommand)
    ).toBe(true)
    expect(stored).toEqual(original)
  } finally {
    jest.useRealTimers()
  }
})

const admin = { user: "root", password: "admin-password", database: "application_db" }

function mockAdminSecret(engine: string, host: string, port: number, user: string) {
  sendSecrets.mockImplementation(async () => ({
    SecretString: JSON.stringify({
      host,
      port,
      engine,
      username: user,
      password: admin.password,
      dbname: admin.database,
    }),
  }))
}

const ssmRoleUpdate = updateRequest(RdsSqlResource.ROLE, username, username, {
  EnableIamAuth: "false",
  PasswordParameterName: name,
})
const unrelatedRoleUpdate = {
  ...ssmRoleUpdate,
  ResourceProperties: { ...ssmRoleUpdate.ResourceProperties, IfNotExists: "true" },
  OldResourceProperties: ssmRoleUpdate.ResourceProperties,
}

async function cutOver() {
  const update = {
    ...ssmRoleUpdate,
    OldResourceProperties: { ...ssmRoleUpdate.OldResourceProperties, EnableIamAuth: "true" },
  }
  expect(await handler(update)).toEqual({ PhysicalResourceId: username })
  await handler(update)
}

describe("fresh password connections after IAM cutover", () => {
  let container: StartedTestContainer | undefined
  let oldSsl: string | undefined
  let tls: MysqlTestTls | undefined

  beforeEach(() => {
    oldSsl = process.env.SSL
    process.env.SSL = "false"
  })

  afterEach(async () => {
    tls?.cleanup()
    tls = undefined
    if (oldSsl === undefined) delete process.env.SSL
    else process.env.SSL = oldSsl
    await container?.stop()
    container = undefined
  })

  test("PostgreSQL revokes rds_iam and preserves existing table grants and connection limit", async () => {
    container = await new GenericContainer("postgres:15")
      .withExposedPorts(5432)
      .withEnvironment({
        POSTGRES_USER: admin.user,
        POSTGRES_PASSWORD: admin.password,
        POSTGRES_DB: admin.database,
      })
      .withWaitStrategy(Wait.forLogMessage("database system is ready to accept connections", 2))
      .start()
    const endpoint = { host: container.getHost(), port: container.getMappedPort(5432) }
    mockAdminSecret("postgres", endpoint.host, endpoint.port, admin.user)
    const connection = new Client({ ...admin, ...endpoint })
    await connection.connect()
    try {
      await connection.query("CREATE ROLE rds_iam")
      await handler(createRequest(RdsSqlResource.ROLE, username, { EnableIamAuth: "true" }))
      await connection.query("ALTER ROLE application CONNECTION LIMIT 4")
      await connection.query("CREATE TABLE cutover (id integer); INSERT INTO cutover VALUES (1)")
      await connection.query("GRANT SELECT ON cutover TO application")

      await handler(createPassword)
      const original = stored
      if (!original) throw new Error("Expected a generated password")
      await cutOver()

      const verifierQuery = "SELECT rolpassword FROM pg_authid WHERE rolname = $1"
      const beforeUpdate = await connection.query(verifierQuery, [username])
      await handler(unrelatedRoleUpdate)
      const afterUpdate = await connection.query(verifierQuery, [username])
      expect(afterUpdate.rows[0].rolpassword === beforeUpdate.rows[0].rolpassword).toBe(true)
      expect(stored).toEqual(original)
      const result = await connection.query(
        "SELECT rolconnlimit, pg_has_role(rolname, 'rds_iam', 'MEMBER') AS iam FROM pg_roles WHERE rolname = 'application'"
      )
      expect(result.rows).toEqual([{ rolconnlimit: 4, iam: false }])
      const app = new Client({ ...admin, ...endpoint, user: username, password: original.Value })
      await app.connect()
      try {
        expect((await app.query("SELECT current_user, id FROM cutover")).rows).toEqual([
          { current_user: username, id: 1 },
        ])
      } finally {
        await app.end()
      }
      await handler(deletePassword)
      await expect(handler(unrelatedRoleUpdate)).rejects.toThrow(
        `password parameter ${name} is missing`
      )
    } finally {
      await connection.end()
    }
  }, 60_000)

  test.each([
    {
      image: "mysql:8",
      command: ["--mysql-native-password=ON"],
      auth: "WITH mysql_native_password BY 'old-password'",
    },
    { image: "mariadb:11.4", command: [], auth: "VIA unix_socket" },
  ])(
    "$image replaces the authentication plugin without losing grants or limits",
    async ({ image, command, auth }) => {
      container = await new GenericContainer(image)
        .withCommand(command)
        .withExposedPorts(3306)
        .withEnvironment({ MYSQL_ROOT_PASSWORD: admin.password, MYSQL_DATABASE: admin.database })
        .start()
      // Only MySQL needs TLS for caching_sha2_password. Keep MariaDB's non-TLS coverage.
      if (image === "mysql:8") tls = await mysqlTestTls(container)
      const endpoint = {
        host: container.getHost(),
        port: container.getMappedPort(3306),
        ssl: tls?.ssl,
      }
      mockAdminSecret("mysql", endpoint.host, endpoint.port, admin.user)
      const connection = await createConnection({ ...admin, ...endpoint })
      try {
        // The RDS-only plugin isn't available locally. Start with a non-default
        // plugin so the test proves ALTER USER actually replaces it.
        await connection.query(
          `CREATE USER 'application'@'%' IDENTIFIED ${auth} WITH MAX_USER_CONNECTIONS 4`
        )
        await connection.query("CREATE TABLE cutover (id integer)")
        await connection.query("INSERT INTO cutover VALUES (1)")
        await connection.query("GRANT SELECT ON application_db.cutover TO 'application'@'%'")

        await handler(createPassword)
        const original = stored
        if (!original) throw new Error("Expected a generated password")
        await cutOver()
        await handler(unrelatedRoleUpdate)
        expect(stored).toEqual(original)
        const [limits] = await connection.query(
          "SELECT max_user_connections FROM mysql.user WHERE User = 'application'"
        )
        expect(limits).toEqual([{ max_user_connections: 4 }])
        const app = await createConnection({
          ...admin,
          ...endpoint,
          user: username,
          password: original.Value,
        })
        try {
          const [rows] = await app.query("SELECT CURRENT_USER() AS username, id FROM cutover")
          expect(rows).toEqual([{ username: `${username}@%`, id: 1 }])
        } finally {
          await app.end()
        }
      } finally {
        await connection.end()
      }
    },
    60_000
  )
})
