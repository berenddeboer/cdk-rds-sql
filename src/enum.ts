export enum RdsSqlResource {
  SCHEMA = "schema",
  ROLE = "role",
  SQL = "sql",
  DATABASE = "database",
  PARAMETER_PASSWORD = "parameter_password",
  GENERATED_PASSWORD = "generated_password",
  IAM_GRANT = "iam_grant",
}

export const GENERATED_PASSWORD_OWNER_TAG = "cdk-rds-sql:password-owner"
