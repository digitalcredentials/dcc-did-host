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

Work in progress: the subjects-file schema, the core's ports and the local
adapters are here; key handling, minting, the CLI, the AWS adapters and the
writer Lambda are still to come.

## Layout

- `src/core/` — the AWS-free core. `subjects.ts` validates the subjects file
  and derives its JSON Schema; `ports.ts` declares the four ports (keys,
  published files, cache, key record). Lint refuses AWS or adapter imports
  here.
- `src/adapters/local/` — local adapters: published files in a directory
  (version token: the SHA-256 of the content), the key record as a JSON file
  or in memory, and a no-op cache.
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
