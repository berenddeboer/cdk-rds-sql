import { PostgresqlEngine } from "./engine.postgresql"

class TestEngine extends PostgresqlEngine {
  public override getPassword(arn: string): Promise<string | undefined> {
    return super.getPassword(arn)
  }
}

describe("PostgreSQL Engine", () => {
  let engine: TestEngine

  beforeEach(() => {
    engine = new TestEngine()
  })

  describe("Role", () => {
    it("should generate SQL to revoke privileges on old database when database is changed", async () => {
      // Mock getPassword implementation
      jest.spyOn(engine, "getPassword").mockResolvedValue("test-password")

      const oldProps = {
        DatabaseName: "olddb",
        PasswordArn: "arn:aws:secretsmanager:region:account:secret:name",
      }

      const newProps = {
        DatabaseName: "newdb",
        PasswordArn: "arn:aws:secretsmanager:region:account:secret:name",
      }

      const sql = await engine.updateRole("testrole", "testrole", newProps, oldProps)

      expect(Array.isArray(sql)).toBe(true)

      // Check for transaction start
      expect(sql[0]).toBe("start transaction")

      // Find the revoke statement for the old database
      const revokeStatement = sql.find(
        (statement) =>
          statement.includes("revoke connect on database") && statement.includes("olddb")
      )
      expect(revokeStatement).toBeDefined()

      // Check for grant statement for the new database
      const grantStatement = sql.find(
        (statement) =>
          statement.includes("grant connect on database") && statement.includes("newdb")
      )
      expect(grantStatement).toBeDefined()

      // Check for transaction commit
      expect(sql[sql.length - 1]).toBe("commit")
    })

    describe("IAM Authentication", () => {
      it("should create role with IAM authentication", async () => {
        const props = {
          EnableIamAuth: true,
          DatabaseName: "testdb",
        }

        const sql = await engine.createRole("iamrole", props)

        expect(Array.isArray(sql)).toBe(true)
        expect(sql[0]).toBe("start transaction")
        expect(sql).toContain("create role iamrole with login")
        expect(sql).toContain("grant rds_iam to iamrole")
        expect(sql[sql.length - 1]).toBe("commit")
      })

      it("should create role without IAM authentication", async () => {
        jest.spyOn(engine, "getPassword").mockResolvedValue("test-password")

        const props = {
          EnableIamAuth: false,
          PasswordArn: "arn:aws:secretsmanager:region:account:secret:name",
          DatabaseName: "testdb",
        }

        const sql = await engine.createRole("passwordrole", props)

        expect(Array.isArray(sql)).toBe(true)
        expect(sql[0]).toBe("start transaction")
        expect(sql).toContain("create role passwordrole with login password 'test-password'")
        expect(sql[sql.length - 1]).toBe("commit")
      })

      it("should switch from password to IAM authentication", async () => {
        const oldProps = {
          EnableIamAuth: false,
          PasswordArn: "arn:aws:secretsmanager:region:account:secret:name",
        }

        const newProps = {
          EnableIamAuth: true,
        }

        const sql = await engine.updateRole("switchrole", "switchrole", newProps, oldProps)

        expect(Array.isArray(sql)).toBe(true)
        expect(sql[0]).toBe("start transaction")
        expect(sql).toContain("grant rds_iam to switchrole")
        expect(sql[sql.length - 1]).toBe("commit")
      })

      it("should switch from IAM to password authentication", async () => {
        jest.spyOn(engine, "getPassword").mockResolvedValue("new-password")

        const oldProps = {
          EnableIamAuth: true,
        }

        const newProps = {
          EnableIamAuth: false,
          PasswordArn: "arn:aws:secretsmanager:region:account:secret:name",
        }

        const sql = await engine.updateRole("switchrole", "switchrole", newProps, oldProps)

        expect(Array.isArray(sql)).toBe(true)
        expect(sql[0]).toBe("start transaction")
        expect(sql).toContain("revoke rds_iam from switchrole")
        expect(sql).toContain("alter role switchrole with password 'new-password'")
        expect(sql[sql.length - 1]).toBe("commit")
      })
    })
  })

  // Add basic tests for other PostgreSQL functionality
  describe("Database", () => {
    it("should generate correct SQL for creating a database", () => {
      const sql = engine.createDatabase("testdb", {})
      expect(sql).toContain("create database testdb")
    })

    it("should only set the owner when adopting an existing database", () => {
      const sql = engine.createDatabase("testdb", { Owner: "owner", IfNotExists: true }, true)
      expect(sql).toEqual(["alter database testdb owner to owner"])
    })

    it("should do nothing when adopting an existing database without owner", () => {
      const sql = engine.createDatabase("testdb", { IfNotExists: true }, true)
      expect(sql).toEqual([])
    })

    it("should create the database when ifNotExists is set but it is missing", () => {
      const sql = engine.createDatabase("testdb", { IfNotExists: true }, false)
      expect(sql).toContain("create database testdb")
    })
  })

  describe("Role with ifNotExists", () => {
    it("should create an IAM role only when missing, and grant rds_iam either way", async () => {
      const sql = await engine.createRole("iamrole", { EnableIamAuth: true, IfNotExists: true })
      expect(sql[0]).toBe("start transaction")
      expect(sql[1]).toContain(
        "IF NOT EXISTS (select from pg_catalog.pg_roles where rolname = 'iamrole')"
      )
      expect(sql[1]).toContain("create role iamrole with login;")
      expect(sql[1]).toContain("alter role iamrole with login;")
      expect(sql).toContain("grant rds_iam to iamrole")
      expect(sql[sql.length - 1]).toBe("commit")
    })

    it("should give an adopted password role the secret's password", async () => {
      jest.spyOn(engine, "getPassword").mockResolvedValue("p'w$$d")
      const sql = await engine.createRole("pwrole", {
        PasswordArn: "arn:aws:secretsmanager:region:account:secret:name",
        IfNotExists: true,
      })
      expect(sql[1]).toMatch(/^DO \$cdk_rds_sql\$/)
      expect(sql[1]).toContain("create role pwrole with login password 'p''w$$d';")
      expect(sql[1]).toContain("alter role pwrole with login password 'p''w$$d';")
      expect(sql[1]).toMatch(/END\$cdk_rds_sql\$;$/)
    })

    it("should create the role unconditionally without ifNotExists", async () => {
      const sql = await engine.createRole("iamrole", { EnableIamAuth: true })
      expect(sql).toEqual([
        "start transaction",
        "create role iamrole with login",
        "grant rds_iam to iamrole",
        "commit",
      ])
    })
  })

  describe("SQL", () => {
    it("should pass through SQL statements", () => {
      const statement = "SELECT * FROM users"
      const sql = engine.createSql("test", { Statement: statement })
      expect(sql).toBe(statement)
    })
  })
})
