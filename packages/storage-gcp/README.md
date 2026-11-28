# Google Cloud storage for Botyard

Select `BOTYARD_DOCUMENTS=firestore` and `BOTYARD_OBJECTS=gcs`. Set `BOTYARD_GCS_BUCKET` to an existing bucket name. An optional `BOTYARD_GCS_PREFIX` scopes all object operations to a directory in that bucket. Allow room for the prefix within GCS's 1,024-byte flat-namespace object name limit.

Both clients use Application Default Credentials. Set `GOOGLE_CLOUD_PROJECT` to select a project explicitly. Workload identity and the standard `GOOGLE_APPLICATION_CREDENTIALS` file path are supported. The runtime identity needs Firestore document read/write and GCS object read/write/list/delete access, for example through `roles/datastore.user` and bucket-scoped `roles/storage.objectUser`.

## Provisioning

Set the project, region, and globally unique bucket name for the deployment. The following creates a Standard edition Native database and a flat-namespace bucket. Set `BOTYARD_FIRESTORE_DATABASE` to use a named database. The default database ID is `(default)`. [Database creation](https://docs.cloud.google.com/firestore/native/docs/manage-databases) · [Bucket creation](https://docs.cloud.google.com/sdk/gcloud/reference/storage/buckets/create)

```sh
database="${BOTYARD_FIRESTORE_DATABASE:-(default)}"
gcloud services enable firestore.googleapis.com storage.googleapis.com --project="$GOOGLE_CLOUD_PROJECT"
gcloud firestore databases create --project="$GOOGLE_CLOUD_PROJECT" \
  --database="$database" --edition=standard --type=firestore-native --location="$REGION"
gcloud storage buckets create "gs://$BOTYARD_GCS_BUCKET" --project="$GOOGLE_CLOUD_PROJECT" \
  --location="$REGION" --uniform-bucket-level-access
gcloud firestore fields ttls update ttl --collection-group=botyardRows --database="$database" \
  --project="$GOOGLE_CLOUD_PROJECT" --enable-ttl
```

## Data layout and indexes

Documents live at `{root}/{hex(pk)}/botyardRows/{hex(sk)}`. The root defaults to `botyard` and can be set through `BOTYARD_FIRESTORE_COLLECTION`. Hex encoding round-trips every allowed key and fits the ID size limit. A query targets one partition subcollection and uses the raw ASCII `sk` field for bounds, ordering, and cursor position. The default collection-scope ascending and descending indexes on that field cover every query. The JSON payload is an opaque string, so nested arrays and arbitrary object field names survive round trips.

The emulator does not enforce production index availability. For deployments that customize indexing, the following `firestore.indexes.json` entries specify both directions and exempt the unused payload and TTL indexes. The TTL policy applies across all `botyardRows` subcollections in the database. Merge these entries into the deployment's index configuration. [Firestore indexes](https://firebase.google.com/docs/firestore/query-data/index-overview) · [Index configuration](https://firebase.google.com/docs/reference/firestore/indexes)

```json
{
  "indexes": [],
  "fieldOverrides": [
    {
      "collectionGroup": "botyardRows",
      "fieldPath": "sk",
      "indexes": [
        { "order": "ASCENDING", "queryScope": "COLLECTION" },
        { "order": "DESCENDING", "queryScope": "COLLECTION" }
      ]
    },
    { "collectionGroup": "botyardRows", "fieldPath": "json", "indexes": [] },
    { "collectionGroup": "botyardRows", "fieldPath": "ttl", "ttl": true, "indexes": [] }
  ]
}
```

The application enforces expiry using millisecond timestamps and its own clock. Firestore asynchronously removes expired records using the companion Timestamp field. Single-document writes use create or an update-time precondition. A bounded cache of observed versions can save the metadata read. Health checks verify write access. Production contention and lock timing differ from the emulator. Each transaction retries eligible aborts through the SDK, rereads every affected key, and rechecks conditions and expiry on each attempt. [TTL policies](https://firebase.google.com/docs/firestore/ttl) · [Transaction contention](https://firebase.google.com/docs/firestore/transaction-data-contention)

GCS uses a generation precondition for exclusive creation. A native XML GET streams the object and headers. Its Last-Modified timestamp has second precision. Recent JSON metadata can be reused when generation and metageneration match. A cold read with custom metadata uses a generation-bound JSON metadata request to preserve surrounding whitespace. Custom JSON endpoints use a metadata request followed by a generation-bound media download. V4 download and upload URLs require a signing service account with a private key or access to IAM signBlob. Workload identity deployments using remote signing also need the IAM Service Account Credentials API. The emulator provides unsigned local access and returns null for signed URLs. [Cloud Storage signing](https://cloud.google.com/storage/docs/access-control/signing-urls-with-helpers)

## Local verification

From the repository root, run the following. The wrapper starts the official Firestore emulator and fake-gcs-server on Docker-assigned loopback ports, creates a test bucket, sets both SDK emulator variables, and removes the containers on exit.

```sh
packages/storage-gcp/scripts/emulators.sh env BOTYARD_TEST_GCP=1 pnpm --filter @botyard/storage-gcp test
pnpm --filter @botyard/storage-gcp test
pnpm --filter @botyard/storage-gcp typecheck
```

To use running emulators, set `FIRESTORE_EMULATOR_HOST` to host:port and `STORAGE_EMULATOR_HOST` to the HTTP origin. Supply a project and precreated bucket with the environment variables above.
