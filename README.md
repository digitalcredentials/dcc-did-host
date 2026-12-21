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
AWS adapters, minting, the CLI and the writer Lambda are here; key rotation
is still to come.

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
  - `DynamoDbLease` and `DynamoDbDueTimes`: the writer's own rows in that
    table, the reconcile lease and the times mints have been due (below).
- `src/writer/` — the writer Lambda: the one function that holds the AWS
  adapters (see [The writer Lambda](#the-writer-lambda)).
- `src/cli/` — `npm run reconcile`, the core against the local adapters.
- `settings.contract.json` — every environment variable the writer reads,
  under its handler string; `dcc-platform` checks its template against it.
- `scripts/build-lambda.mjs` — `npm run build:lambda`, the Lambda bundle.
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

## The writer Lambda

One function, `lambda/index.handler` (`src/writer/`), answers three kinds of
event, told apart by their shape:

- **A Function URL request** (CloudFront sends `/health/*` to it) is answered
  by a Hono app. `GET /health/ready` answers 200
  `{"status":"ready","build":{"repo","sha"}}`, or 503 with `problems` naming a
  setting that did not read or the key record table or bucket it could not
  reach. It writes nothing and carries no values. Any other request is a 404.
- **A CloudFormation custom resource** (`Custom::Reconcile`). On Create and
  Update it runs `reconcile` against the subjects file in the build, named by
  the properties `SubjectsFile` (a path inside the build, such as
  `dcc-platform/subjects.json`) and `SubjectsSha256`, and answers SUCCESS, or
  FAILED with the reason, so a failed reconcile fails the deploy; a reconcile
  still running 5 seconds before Lambda would stop it is answered FAILED too.
  A response that cannot be sent is tried once more, then logged (without its
  URL) and thrown. The response URL must be https on `amazonaws.com`. The file is
  refused unless its SHA-256 is the one named. On Delete it does nothing and
  answers SUCCESS.
- **The hourly schedule**, whose event is
  `{"kind":"schedule","subjectsFile":…,"subjectsSha256":…}`. It runs the same
  `reconcile`, and throws if it fails, so Lambda's `Errors` metric counts it.

Before any work a run refuses a subjects file with a signer tag that
`SIGNER_ROLES` maps to no role. Then it takes the **lease**, so only one
reconcile works at a time: a conditional item in the key record's table
(`pk` `lease#reconcile`, which is no DID and has no `type: key-record`),
which expires when the invocation would have timed out (the writer's role may not delete from the table, so a run releases it by writing it again as expired). If the lease is held,
the schedule exits cleanly and does nothing; a deploy waits for it, and fails
if it is still held when there is too little time left to run, so a deploy
never reports success for a reconcile that did not happen.

After a failed run the writer records, in a second row of the same table
(`state#due-since`), since when each subject's mint has been due. The oldest
one, once more than a day late, is logged on every run as a
`ROTATION_OVERDUE` line (`level` `ERROR`, with `subject`, `dueSeconds` and
`overdueSeconds`); the platform's metric filter turns it into the
`RotationOverdue` metric. Only minting is due work so far.

Logs are one JSON object per line (`timestamp`, `level`, `event`, fields),
written to stdout by `src/writer/logger.ts`: no headers, whole events,
secrets or email addresses, and errors by name and message only.

**Settings.** Every setting is required, none has a default, and each is in
`settings.contract.json`: `ENVIRONMENT`, `ID_HOST`, `BUCKET_NAME`,
`KEY_RECORD_TABLE_NAME`, `DISTRIBUTION_ID_PARAMETER` (the name of the SSM
parameter that holds the distribution's id, which the writer reads when it
reconciles), `KMS_ALIAS_PREFIX`, `WRITER_ROLE_ARN`, `SIGNER_ROLES` (JSON,
each signer tag to its role ARN), `ROTATION_DAYS`,
`OLD_KEY_RETENTION_DAYS_TENANT`, `OLD_KEY_RETENTION_DAYS_REGISTRY` (a whole
number or `forever`), `BUILD_REPO` and `BUILD_SHA`. A missing or invalid one
never crashes start-up: `/health/ready` names it, and a reconcile fails
naming it.

**The build.** `npm run build:lambda` (part of `npm run build`) bundles
`src/writer/index.ts` with esbuild into `dist/lambda/lambda/index.mjs`, with
every dependency inside it except the AWS SDK's service clients, which the
Node 24 runtime provides. `dist/lambda/` is what `dcc-platform` zips; it
copies the subjects file in beside the bundle as `dcc-platform/subjects.json`.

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
