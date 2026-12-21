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

Work in progress: the subjects-file schema, the core's ports, the local
adapters, minting and the CLI are here; the AWS adapters, the writer Lambda
and key rotation are still to come.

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
- `src/cli/` — `npm run reconcile`, the core against the local adapters.
- `test/ports/*.suite.ts` — one shared suite per port; every adapter of a
  port runs it.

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

## License

MIT, see [LICENSE.md](LICENSE.md).
