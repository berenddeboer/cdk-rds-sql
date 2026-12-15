# Working on this code

This code is managed by [projen](https://github.com/projen/projen).
[mise](https://mise.jdx.dev/) installs the Node.js and pnpm versions pinned in
[`mise.toml`](mise.toml), along with
[hk](https://hk.jdx.dev/) for Git hooks. Biome handles formatting and linting.

Testcontainers is a development-only dependency;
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
`pnpm exec projen biome`. Tests require Docker. The TypeScript version
must stay within the release line supported by jsii. See
[`.projenrc.ts`](.projenrc.ts) for the TypeScript and jsii versions.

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
