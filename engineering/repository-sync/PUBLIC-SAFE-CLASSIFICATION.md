# Public-safe repository boundary

The public `aetherica/x` repository is the production-facing codebase. The private `aetherica/xs` repository is a separate experimental and administrative environment.

## Classification rule

Only code that is reusable without Lab-specific identities, private datasets, privileged controls, experimental provider credentials, private resource identifiers or Lab deployment assumptions may be considered for public import.

The following remain private to the Lab and are not copied into this public repository: experimental model and inference configuration; private chat and administration flows; owner identities and privileged governance; OTP and credential-encryption implementation details tied to Lab accounts; internal operational/legal materials; evaluation datasets and model recipes; Lab database migrations, resource identifiers, and secrets.

## Current reverse-sync disposition

The complete XS-only path set was reviewed against the two tracked Git trees. Its unique content belongs to the private Lab categories above or to the private synchronization ledger. No XS-only Lab implementation was copied into this public repository.

The reusable Python AgentRuntime, OpenAI-compatible backend, pipeline agent and associated tests already have identical Git blob content in both repositories; no duplicate copy was necessary. Divergent shared files remain under explicit review and are not considered eligible for an unreviewed whole-file replacement.

## Environment isolation

Production Worker identity, production Postgres/Hyperdrive, production OAuth callbacks, production KV/storage, and release provenance remain X-owned. Lab Worker identity, D1/KV/DO/Workers AI resources, Lab callbacks, migrations, and secrets remain XS-owned. Configuration is never synchronized by blind file copy.

This document intentionally records the public/private policy without disclosing private Lab paths, resource IDs, internal documents, datasets or credentials.


## Public-safe reverse contributions from the private Lab — 2026-12-11

Two complementary test-only improvements were reviewed and reverse-ported from XS into the shared public X test suite at commit `d51df6c5e37028b0ad14bc725289fa4e84d899d5`:

- `deploy/cloudflare-ts/test/accounts.test.ts`: sign-in chooser and account sign-in-method UI assertions. Fixtures use synthetic provider IDs and dates; no Lab account, owner identity, secret or private data is included.
- `deploy/cloudflare-ts/test/sources.test.ts`: regression assertions for the explicit epistemic boundary and claims linked to two current engine-checked independent origins. The underlying implementation is already shared; the tests improve public regression coverage.

Both test files are now byte-identical across X and XS. No XS-only runtime implementation, Lab migration, model/evaluation data, privileged governance, internal runbook or credential was imported into public X. No production deployment was triggered or performed by this test-only reverse port.


A third public-safe reverse contribution was committed to X at `47d10719aab9289183a72daa223ffbb2f37cacef`:

- `deploy/node/test/pg-storage.test.ts`: the Lab's structured owner-storage diagnostic regression assertion was added to the public test suite. It checks a synthetic `rigorx_error` event for the `owner_storage` persist phase; it contains no real owner data or credentials.

The test's underlying diagnostic implementation already exists in the shared X `pg-owners.ts`; the reverse port adds regression coverage only. No Lab-specific runtime, migration, dataset or secret was imported.
