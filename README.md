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

Anyone can run it: the CLI keeps keys in a folder and writes the published
files to another, so the service is usable outside DCC and without AWS (see
[Hosting on GitHub Pages](#hosting-on-github-pages)).

## Layout

- `src/core/` — the AWS-free core. `subjects.ts` validates the subjects file
  and derives its JSON Schema; `ports.ts` declares the four ports (keys,
  published files, cache, key record); `webvh.ts` builds a did:webvh log's
  first entry, appends later entries and derives the did:web document from a
  log; `lifecycle.ts` holds the key lifecycle's rules (when a key is due to
  rotate, move, be deleted or leave the document); `reconcile.ts` brings the
  published files and key record to what the subjects file and those rules
  want. Lint refuses AWS or adapter imports here.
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
| `compromised` | no       | Keys suspected compromised: verification-method ids or Multikeys (below).                 |
| `retired`     | no       | `true`: the subject is retired; its signing key is deleted, its log kept and served.      |

- `kind` sets how long old public keys stay listed: a tenant's for
  `OLD_KEY_RETENTION_DAYS_TENANT`, a registry DID's for ever.
- `rotate: scheduled` subjects (tenants, registry branches, DCC's own DIDs)
  get a new signing key every `ROTATION_DAYS`; `on-demand` subjects (registry
  roots) only when a key is marked compromised. Update keys are replaced only
  when marked compromised.
- `signerTag` names the one IAM role (in the writer's `SIGNER_ROLES`) that may
  sign with the subject's signing keys: a tenant's name, or a registry chain
  such as `registry-members`.
- `compromised` entries name a key the way a reader finds it: a signing key's
  verification-method id from `did.jsonl` or `did.json`
  (`did:webvh:<SCID>:<host>:u:<name>#z6Mk…` or
  `did:web:<host>:u:<name>#z6Mk…`), or an update key as `did.jsonl`'s
  `updateKeys` lists it (`z6Mk…`). A mark that names no key of the subject
  fails the subject, and the deploy with it. Marks stay in the file
  afterwards; once acted on, they change nothing.
- `retired` is for ever, and the name is never reused.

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

## The key lifecycle

After minting, every run moves each subject's keys on by the rules in
`src/core/lifecycle.ts`. Signers never need a restart or a change: they sign
through the subject's KMS alias, and only this service moves it.

### Scheduled rotation

For a `scheduled` subject whose signing key has been current for
`ROTATION_DAYS`:

1. **Publish.** A new signing key is made, tagged like the first (`dcc:role`,
   `dcc:signer`, `dcc:did`) and recorded `pending`. One log entry, signed by
   the update key, adds it to the document as an `assertionMethod` Multikey;
   `did.jsonl` and `did.json` are written and invalidated. What it signs will
   verify from now on, but nothing signs with it yet.
2. **Move the alias**, once the new log has been published for the log's
   `ttl` (300 s), so every cached copy of the document, at CloudFront or at a
   resolver, lists the new key. With the hourly schedule this is the next
   run. The new key becomes `current`, the old one `retired`.
3. **Delete the old private key**, a day after the alias moved: signers
   refresh the alias every few minutes, and the day covers one that was busy
   or cut off from KMS. The key is scheduled for deletion (KMS's 30-day
   window), so it signs no more. Its public key stays listed, so what it
   signed still verifies.
4. **Remove the old public key**, once it has been retired for its kind's
   retention: a log entry takes it out of the document. With `forever` (prod,
   and registry DIDs everywhere) it stays listed for good.

The waits, as staging runs them (`ROTATION_DAYS` 7, tenant retention 30):

| Step                    | When                           | Why                                              |
| ----------------------- | ------------------------------ | ------------------------------------------------ |
| New key published       | 7 days after the last rotation | `ROTATION_DAYS`                                  |
| Alias moved             | 5 min or more later (next run) | The log's `ttl` and `Cache-Control: max-age=300` |
| Old private key deleted | 1 day after the alias moved    | Signers' alias refresh, with margin              |
| Old public key removed  | 30 days after the alias moved  | Tenant retention in staging and alpha            |

The alias and deletion waits are the core's defaults (the alias waits one
`ttl`; deletion waits a day); `ROTATION_DAYS` and the two retention settings
come from the deploy.

### Compromise

A suspected key is named under its subject's `compromised` in the subjects
file, by a pull request to `dcc-platform`; the deploy reconciles it, and git
is the audit trail. The waits are skipped:

- **A signing key in use:** one run makes a new key, writes one log entry
  that adds it and removes the suspect key, moves the alias at once, and
  schedules the suspect key for deletion at once. What it signed stops
  verifying and is reissued.
- **A signing key not in use** (retired, or pending): one entry removes it,
  and its private key is scheduled for deletion if it was not already. A
  pending key is replaced, and the alias waits for the replacement as in a
  rotation.
- **An update key:** one entry, signed by the old update key (did:webvh
  requires it), names a new one in `updateKeys`; the old one is scheduled for
  deletion. Later entries are signed by the new key.

The fast stop, while the pull request is in flight, is the platform's own:
suspend the tenant, or stop the registry chain's CI. Nobody disables KMS keys
by hand.

### Retirement

`retired: true` retires every signing key of the subject and schedules each
for deletion at once. Its public keys stay listed and its update key is kept,
so the log can still be moved, or a key removed if a breach is found later.
The log is never written with did:webvh's `deactivated`, which resolvers
treat as dead; from then on it is written only to remove a key marked
compromised. Retention does not apply to a retired subject's keys, and its
alias is left alone (KMS deletes an alias with its key).

### The signing alias

Every run checks that each subject's alias points at its current signing key,
and puts it back if it was deleted, or moved by anyone else.

### When a run dies

Every step is safe to repeat, and each decides from what the log and the key
record already show: a new key is tagged and recorded `pending` before any
log names it; a log that lists keys the record does not yet show as published
is invalidated again before the record catches up; an alias is moved, or a
deletion scheduled, before the record says so. So a run that dies between
any two calls is finished by the next; the tests kill a run at every call of
every lifecycle step to check it. A key made but not yet recorded when a run
dies is left unused, and the next run makes another.

## Operating it

Everything an operator does is a change to `dcc-did-host/subjects.<env>.json`
in `dcc-platform`, reviewed and deployed like any other. Nobody writes to the
bucket, the key record or KMS by hand.

- **Add a DID:** add the subject. Its signer tag needs a role in the stack's
  `SIGNER_ROLES` first, or the deploy fails before doing anything.
- **Rotate now:** mark the current signing key `compromised`. There is no
  other on-demand rotation; registry roots rotate only this way.
- **A key is suspected:** stop its use first (suspend the tenant, or stop the
  chain's CI), then mark it `compromised`.
- **Retire a subject:** set `retired: true`. Never delete the subject or
  reuse its name.
- **`ROTATION_OVERDUE`:** some work has been due for over a day and the runs
  keep failing. The line names the `subject` and the `action` (`mint`,
  `retire`, `compromise`, `publish-key`, `move-alias`, `rotate`,
  `delete-key`, `remove-key`); the `RECONCILE_FAILED` lines beside it say
  why.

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
(`state#due-since`), since when each piece of due work has been due: a mint,
retirement or compromise since it was first seen so, and a rotation, alias
move, deletion or removal since the time the key record says it fell due.
The oldest, once more than a day late, is logged on every run as a
`ROTATION_OVERDUE` line (`level` `ERROR`, with `subject`, `action`,
`dueSeconds` and `overdueSeconds`); the platform's metric filter turns it
into the `RotationOverdue` metric. After a good run nothing is due.

Logs are one JSON object per line (`timestamp`, `level`, `event`, fields),
written to stdout by `src/writer/logger.ts`: no headers, whole events,
secrets or email addresses, and errors by name and message only.

**Settings.** Every setting is required, none has a default, and each is in
`settings.contract.json`: `ENVIRONMENT`, `ID_HOST`, `BUCKET_NAME`,
`KEY_RECORD_TABLE_NAME`, `DISTRIBUTION_ID_PARAMETER` (the name of the SSM
parameter that holds the distribution's id, which the writer reads when it
reconciles), `KMS_ALIAS_PREFIX`, `WRITER_ROLE_ARN`, `SIGNER_ROLES` (JSON,
each signer tag to its role ARN), `ROTATION_DAYS`,
`OLD_KEY_RETENTION_DAYS_TENANT` (a whole number or `forever`),
`OLD_KEY_RETENTION_DAYS_REGISTRY` (`forever` only: registry DIDs keep old
public keys in every environment), `BUILD_REPO` and `BUILD_SHA`. A missing or invalid one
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

It does everything the writer does, against local adapters: minting, the
key lifecycle, and keeping the published files right.

- `--subjects`: the subjects file.
- `--out`: where the published files go; serve this folder at the host.
- `--keys`: the local keys (`index.json` and `private/<ref>.pem`) and the
  key record (`key-record.json`). It holds private keys: never commit or
  serve it.
- `--host`: the host DIDs are minted under, with an optional port, such as
  `id.localhost:8787`.
- `--rotation-days`: days a `scheduled` signing key is used before it is
  replaced; 90 if left out.
- `--retention-tenant`: days a tenant's retired public key stays listed, or
  `forever` (the default). Registry subjects keep theirs for ever; that is
  not a setting.

Each line of output names what happened to a subject (`minted`, `resumed`,
`republished`, `updated`, `unchanged` or `not-minted`), its did:webvh DID and
its did:web twin, and for `updated` the steps in brackets (`key-created`,
`log-updated`, `alias-moved`, `deletion-scheduled`, and so on). Running the
same command again changes nothing that is done or not yet due. If `--out` is
wiped and `--keys` kept, it publishes the same files again, but only while
each log is still its first entry: after that the log is the only copy of the
DID's history, so keep `--out`.

The aliases live in `--keys/index.json`; a local signer reads its subject's
alias there to find the current key.

## Ports and adapters

The core talks to the world through four ports, declared in
`src/core/ports.ts`:

| Port                 | Does                                                                     | Local                                  | AWS                 |
| -------------------- | ------------------------------------------------------------------------ | -------------------------------------- | ------------------- |
| `KeysPort`           | Ed25519 keys: create, tag with the DID, sign, aliases, schedule deletion | `DirectoryKeys`                        | `KmsKeys`           |
| `PublishedFilesPort` | The served files, each written only if unchanged since it was read       | `DirectoryPublishedFiles`              | `S3PublishedFiles`  |
| `CachePort`          | Make the read path serve the new content of some paths                   | `NoopCache`                            | `CloudFrontCache`   |
| `KeyRecordPort`      | The private key record, one entry per DID, written only if unchanged     | `JsonFileKeyRecord`, `MemoryKeyRecord` | `DynamoDbKeyRecord` |

To add an adapter (another cloud's key service, say, or another store for the
key record):

1. Implement the port in `src/adapters/<name>/`, keeping the cloud's SDK
   there; lint refuses it in `src/core/`.
2. Run the port's shared suite against it, as
   `test/adapters/local/local-adapters.test.ts` does:
   `keysSuite('MyKeys', async () => ({ port, reopen, cleanup }))`, where
   `reopen` opens a second instance over the same store. The suites
   (`test/ports/*.suite.ts`) are the contract: conflicts on stale versions,
   repeatable tagging and deletion scheduling, `UnknownKeyError` for an
   unknown key, signatures that verify, and so on.
3. Build a `Reconciler` with it, as `src/cli/reconcile.ts` (local) and
   `src/writer/index.ts` (AWS) do.

## Hosting on GitHub Pages

The CLI can mint DIDs for GitHub Pages to serve, with no AWS. This example
mints only: rotation needs the keys at hand on every run, and keys must never
be in a repository.

DIDs live at `/u/<name>/` on the host, so use a user or organization site
(`<owner>.github.io`) or a custom domain, not a project site under a path.

1. Mint on your own machine, keeping the keys private and out of git:

   ```sh
   npm run reconcile -- --subjects subjects.json \
     --out ./site --keys ~/private/did-keys --host example.github.io
   ```

2. Commit `site/` (only public files: `u/<name>/did.jsonl` and `did.json`)
   to the Pages repository, and publish it with a workflow:

   ```yaml
   # .github/workflows/pages.yml
   on:
     push:
       branches: [main]
   permissions:
     contents: read
     pages: write
     id-token: write
   jobs:
     deploy:
       runs-on: ubuntu-latest
       environment: github-pages
       steps:
         - uses: actions/checkout@v4
         - uses: actions/upload-pages-artifact@v3
           with:
             path: site
         - uses: actions/deploy-pages@v4
   ```

Pages sets its own `Content-Type` and cache headers, so `did.jsonl` may not
be served as `text/jsonl`, which did:webvh only recommends. Nothing moves an
alias for you here: a signer uses the key the CLI's alias names in
`index.json`.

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
