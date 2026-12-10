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
