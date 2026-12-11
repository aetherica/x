# Public repository distribution policy

Everything committed to this repository is publicly accessible. Content must therefore be suitable for independent public review and distribution.

## Admission criteria

Only code, tests and documentation intended for public use may be committed here. A contribution must be self-contained, have a clear public purpose, and be reviewed for accidental disclosure before it is added.

Do not add:
- credentials, tokens, signing keys, private endpoints or non-public resource identifiers;
- real account, owner, customer or worker data;
- internal administration flows, privileged governance rules or private operational procedures;
- non-public model configurations, evaluation corpora, training data or unreleased research material;
- environment-specific migrations, deployment state or configuration that belongs to another runtime.

## Environment and resource separation

Production runtime configuration, identity providers, OAuth callbacks, databases, storage namespaces, release provenance and secrets are managed independently from development and test environments.

Never copy deployment configuration wholesale. Use synthetic examples and test fixtures; preserve the resource IDs, credentials, callback origins and storage contracts owned by each environment.

## Test and documentation requirements

- Test fixtures must be synthetic and must not contain real personal, account or customer data.
- Security-sensitive behavior must be covered by regression tests without exposing secret values.
- Documentation must describe only capabilities and operational facts that are appropriate for public distribution.
- A source file's presence in this repository does not, by itself, establish that a feature is deployed, enabled or production-ready.

## Review standard

Before committing, classify each changed path by its purpose and runtime ownership. Review implementation and configuration changes separately. Do not replace divergent files wholesale where they encode different runtime behavior. Keep public-facing history and commit messages free of non-public project names, resource identifiers and transfer details.
