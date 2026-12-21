# dcc-did-host

The service that creates, hosts and rotates DIDs for the Digital Credentials
Consortium's exchange-service tenants, the DCC registry and DCC's own
services, at `id.<env>.dccommons.org/u/<name>`. Every DID it hosts is a
did:webvh log (`did.jsonl`) with a did:web document (`did.json`) derived from
it, the two linked by `alsoKnownAs`. It holds each DID's update and signing
keys in AWS KMS, signs only DID log entries, and never signs credentials:
signers find their current key through a KMS alias it moves. The DIDs it
should hold are committed as data, in a subjects file, and it reconciles to
them on every deploy and on a timer, so nobody mints or rotates a DID by
hand. The core has no AWS code, so it can also run against local keys and a
folder.

Work in progress: the subjects-file schema, the core's ports, the local and
AWS adapters, minting and the CLI are here; the writer Lambda and key
rotation are still to come.

## Layout

- `src/core/` — the AWS-free core. `subjects.ts` validates the subjects file
  and derives its JSON Schema; `ports.ts` declares the four ports (keys,
  published files, cache, key record); `webvh.ts` builds a did:webvh log's
  first entry and derives the did:web document from a log; `reconcile.ts`
  brings the published files and key record to what the subjects file wants.
  Lint refuses AWS or adapter imports here.
- `src/adapters/local/` — local adapters: Ed25519 keys as files in a
  directory, published files in a directory (version token: the SHA-256 of
  the content), the key record as a JSON file or in memory, and a no-op
  cache.
- `src/adapters/aws/` — AWS adapters, imported from
  `src/adapters/aws/index.ts` (the package index leaves them out, so the CLI
  loads no AWS SDK):
  - `KmsKeys`: Ed25519 KMS keys (`ECC_NIST_EDWARDS25519`), ref = key ARN,
    signing with `ED25519_SHA_512` over the raw message. Tags `dcc:role`
    (`update` or `signing`) and, for signing keys, `dcc:signer` at creation;
    `dcc:did` once, when the DID is known (the writer's IAM refuses a
    second). Aliases are the configured prefix
    (`alias/dcc-did-host/<env>/`) plus the subject's name. Deletion is
    `ScheduleKeyDeletion`, never disable. Each key is made with its key
    policy (`key-policy.ts`), naming principals, never tags: the account
    administers the key through IAM, its policy included, but never signs,
    grants or moves an alias; the writer's role (`writerRoleArn`) reads it,
    schedules its deletion and may change its policy (KMS's lockout check
    asks for that; the writer never does), signs only with update keys and
    points only signing keys' aliases; the one role the
    subject's signer tag maps to (`signerRoles`) signs with its signing
    keys. A signer tag with no role makes no key.
  - `S3PublishedFiles`: one object per published path, version = ETag,
    writes conditioned with `If-None-Match: *` or `If-Match`, each with its
    `Content-Type` and `Cache-Control: max-age=300`.
  - `CloudFrontCache`: one invalidation per call, of exactly the paths given.
  - `DynamoDbKeyRecord`: one item per DID in a table keyed by `pk`, with
    `type: key-record`, a numeric `version` every write is conditioned on,
    and the entry as a map. Other rows in the table are left alone.
- `src/cli/` — `npm run reconcile`, the core against the local adapters.
- `test/ports/*.suite.ts` — one shared suite per port; every adapter of a
  port runs it. The AWS adapters run them against stateful fakes of S3,
  DynamoDB, CloudFront and KMS (`test/adapters/aws/fakes.ts`, through
  `aws-sdk-client-mock`), and against real AWS on request (below).

## The subjects file

```json
{
  "subjects": [
    {
      "name": "qa",
      "kind": "tenant",
      "rotate": "scheduled",
      "signerTag": "qa"
    },
    {
      "name": "registry",
      "kind": "registry",
      "rotate": "on-demand",
      "signerTag": "registry-members"
    }
  ]
}
```

| Field         | Required | Meaning                                                                                   |
| ------------- | -------- | ----------------------------------------------------------------------------------------- |
| `name`        | yes      | One lowercase segment (`^[a-z0-9][a-z0-9-]*$`); the DID is at `/u/<name>/`. Never reused. |
| `kind`        | yes      | `tenant` or `registry`.                                                                   |
| `rotate`      | yes      | `scheduled` (signing keys rotate on the timer) or `on-demand`.                            |
| `signerTag`   | yes      | Names the signer role that may use the signing key.                                       |
| `compromised` | no       | Ids of keys marked compromised.                                                           |
| `retired`     | no       | `true`: the subject is retired; its log is kept and served.                               |

Unknown fields and duplicate names fail validation. New fields (a later
optional `domain`, for instance) are added as optional, so existing files stay
valid.

The schema is also committed as JSON Schema in
[`subjects.schema.json`](subjects.schema.json), so other repositories can
check a subjects file against it at a pinned commit. It is generated from the
validator in `src/core/subjects.ts`: after changing the validator, run
`npm run schema` and commit the result; a test fails while the two differ.
JSON Schema cannot say that names are unique, so `parseSubjectsFile` checks
that too.

## What `reconcile` does

For every subject in the subjects file with no DID yet, `reconcile`:

1. creates an Ed25519 update key and a first signing key (tagged with the
   subject's `signerTag`);
2. builds and signs, with the update key, the first entry of a did:webvh log:
   `portable: true`, the update key as its only `updateKeys`, the signing key
   as an `assertionMethod` Multikey, the did:web twin in `alsoKnownAs`,
   `ttl` 300, no witnesses and no pre-rotation;
3. tags both keys with the DID, once (in AWS, the writer may set a key's
   `dcc:did` only once), and records the DID and its keys in the key
   record, marked `minting`;
4. publishes `u/<name>/did.jsonl` and the did:web document derived from it,
   `u/<name>/did.json`, and invalidates both paths;
5. points the subject's signing alias (named after the subject) at the
   signing key, and clears the `minting` mark.

The DIDs are `did:webvh:<SCID>:<host>:u:<name>` and `did:web:<host>:u:<name>`
(a port's colon is written `%3A`). A run that dies after the key record is
written is finished by the next one, which repeats steps 4 and 5 safely and
never tags the keys again; a run that dies before it leaves its keys unused,
and the next run mints with new ones. A subject missing from the
file is never touched, and a name the key record already holds is never
minted again. A retired subject that never had a DID gets none.

For every subject that already has a DID, each run checks the read path: a
log that is missing or not a valid did:webvh log is written again from the
key record (the first entry, rebuilt with the same DID from the keys and the
recorded `created` time), and a `did.json` that is missing or differs from
the derivation is written again; only the paths written are invalidated. A
DID in the key record that was minted under another host fails its subject:
the host is not changed by changing configuration.

## Running it locally

```sh
npm ci
npm run reconcile -- --subjects test/fixtures/subjects.json \
  --out ./site --keys ./keys --host id.localhost
```

- `--subjects`: the subjects file.
- `--out`: where the published files go; serve this folder at the host.
- `--keys`: the local keys (`index.json` and `private/<ref>.pem`) and the
  key record (`key-record.json`). It holds private keys: never commit or
  serve it.
- `--host`: the host DIDs are minted under, with an optional port, such as
  `id.localhost:8787`.

Each line of output names what happened to a subject (`minted`, `resumed`,
`republished`, `unchanged` or `not-minted`), its did:webvh DID and its
did:web twin. Running the same command again changes nothing; if `--out` is
wiped and `--keys` kept, it publishes the same files again.

## Development

Node 24 (`.nvmrc`).

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build
```

### The AWS adapters against real AWS

`npm run test:aws` runs the shared suites against real AWS, with credentials
and Region from the usual chain (`AWS_PROFILE`, `AWS_REGION`). Each suite
runs when what it needs is named. The KMS suite makes a few Ed25519 keys
whose policies name the role the tests run as, as both writer and signer,
under a fresh alias prefix below `DCC_DID_HOST_TEST_ALIAS_PREFIX` (default
`alias/dcc-did-host/test/`), then deletes the aliases and schedules the keys
for deletion in 7 days. The S3 and DynamoDB suites each need a bucket or
table kept for these tests, which must be empty (the suite refuses one that
is not, and empties it after each test):

| Variable                            | Suite                                                   |
| ----------------------------------- | ------------------------------------------------------- |
| `DCC_DID_HOST_TEST_ROLE_ARN`        | KMS keys (the IAM role the tests run as, with its path) |
| `DCC_DID_HOST_TEST_BUCKET`          | S3 published files                                      |
| `DCC_DID_HOST_TEST_TABLE`           | DynamoDB key record (partition key `pk`, a string)      |
| `DCC_DID_HOST_TEST_DISTRIBUTION_ID` | CloudFront invalidations                                |

```sh
AWS_PROFILE=dcc-staging AWS_REGION=us-east-1 \
  DCC_DID_HOST_TEST_ROLE_ARN=arn:aws:iam::<account>:role/<path>/<role> \
  npm run test:aws
```

## License

MIT, see [LICENSE.md](LICENSE.md).
