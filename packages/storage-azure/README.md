# Botyard storage on Azure

Select `BOTYARD_DOCUMENTS=cosmos` and `BOTYARD_OBJECTS=azure-blob`. The server needs this workspace package as a dependency. It also exports `CosmosDocumentStore` and `AzureBlobObjectStore` for direct construction.

| Variable | Value |
| --- | --- |
| `BOTYARD_COSMOS_ENDPOINT` | Required Cosmos DB for NoSQL HTTPS endpoint. |
| `BOTYARD_COSMOS_KEY` | Secret account key. Omit to use DefaultAzureCredential. |
| `BOTYARD_COSMOS_DATABASE` | Database ID, default `botyard`. |
| `BOTYARD_COSMOS_CONTAINER` | Container ID, default `botyard`. |
| `BOTYARD_COSMOS_CREATE` | Set to `1` for lazy key-authenticated creation of missing resources. |
| `BOTYARD_AZURE_STORAGE_ACCOUNT_URL` | Blob service URL for DefaultAzureCredential. Required when the connection string is omitted. |
| `BOTYARD_AZURE_STORAGE_CONNECTION_STRING` | Secret alternative to the account URL. Takes precedence when set. |
| `BOTYARD_AZURE_BLOB_CONTAINER` | Required name of a private blob container. It must exist unless `BOTYARD_AZURE_BLOB_CREATE=1`. |
| `BOTYARD_AZURE_BLOB_CREATE` | Set to `1` to create a missing container (needs permission to create containers). |
| `BOTYARD_AZURE_BLOB_PREFIX` | Optional literal prefix. Include a trailing slash for a directory-style prefix. |

## Provision with Azure CLI

Run in Bash with an authenticated provisioning identity. Set `COSMOS_ACCOUNT` and `BLOB_ACCOUNT` to available globally unique names and `PRINCIPAL_ID` to the application identity's object ID. The provisioning identity needs resource creation, Cosmos SQL role-assignment write and Azure role-assignment write permissions. The application uses the data roles below.

```bash
: "${COSMOS_ACCOUNT:?Set the Cosmos account name}" "${BLOB_ACCOUNT:?Set the storage account name}" "${PRINCIPAL_ID:?Set the managed identity object ID}"
rg_name=botyard-rg
region=eastus
az group create -n "$rg_name" -l "$region"
az cosmosdb create -g "$rg_name" -n "$COSMOS_ACCOUNT" --kind GlobalDocumentDB \
  --locations regionName="$region" failoverPriority=0 isZoneRedundant=false \
  --default-consistency-level Strong --enable-multiple-write-locations false
az cosmosdb sql database create -g "$rg_name" -a "$COSMOS_ACCOUNT" -n botyard
index_policy='{"indexingMode":"consistent","automatic":true,"includedPaths":[{"path":"/*"}],"excludedPaths":[{"path":"/json/?"}]}'
az cosmosdb sql container create -g "$rg_name" -a "$COSMOS_ACCOUNT" -d botyard -n botyard \
  --partition-key-path /pk --partition-key-version 2 --ttl -1 --idx "$index_policy" --throughput 400
az cosmosdb sql role assignment create -g "$rg_name" -a "$COSMOS_ACCOUNT" \
  --principal-id "$PRINCIPAL_ID" --scope "/dbs/botyard/colls/botyard" \
  --role-definition-id 00000000-0000-0000-0000-000000000002

az storage account create -g "$rg_name" -n "$BLOB_ACCOUNT" -l "$region" \
  --sku Standard_LRS --kind StorageV2 --hns false --allow-blob-public-access false
az storage container-rm create -g "$rg_name" --storage-account "$BLOB_ACCOUNT" -n botyard --public-access off
blob_id=$(az storage account show -g "$rg_name" -n "$BLOB_ACCOUNT" --query id -o tsv)
az role assignment create --assignee-object-id "$PRINCIPAL_ID" --assignee-principal-type ServicePrincipal \
  --role "Storage Blob Data Contributor" --scope "$blob_id/blobServices/default/containers/botyard"
az role assignment create --assignee-object-id "$PRINCIPAL_ID" --assignee-principal-type ServicePrincipal \
  --role "Storage Blob Delegator" --scope "$blob_id"

export BOTYARD_DOCUMENTS=cosmos BOTYARD_OBJECTS=azure-blob BOTYARD_AZURE_BLOB_CONTAINER=botyard
export BOTYARD_COSMOS_ENDPOINT=$(az cosmosdb show -g "$rg_name" -n "$COSMOS_ACCOUNT" --query documentEndpoint -o tsv)
export BOTYARD_AZURE_STORAGE_ACCOUNT_URL=$(az storage account show -g "$rg_name" -n "$BLOB_ACCOUNT" --query primaryEndpoints.blob -o tsv)
```

The Cosmos role above is **Cosmos DB Built-in Data Contributor**. Provision the database and container through the management plane when using managed identity. Cosmos data-plane creation with an Entra token can return 403/5300. The Blob Delegator assignment lets the identity request user delegation keys at account scope. [Cosmos authorization](https://learn.microsoft.com/azure/cosmos-db/troubleshoot-forbidden) · [Delegation key permissions](https://learn.microsoft.com/rest/api/storageservices/create-user-delegation-sas)

## Data layout and service limits

Use a **single writer region and Strong account consistency**. Every client requests Strong, including reads preceding a conditional write. Independent server processes can read one another's committed writes. The store uses the SDK's 429 retry policy and maps exhausted throttling to a storage error.

The partition key is `/pk`. Item IDs are unpadded base64url of the ASCII sort key. The raw `sk` field drives the parameterized range predicates and both directions of `ORDER BY`. Cosmos uses a range index for single-property ordering. The default policy supplies that index in both directions. The policy in the CLI example retains it and excludes the serialized JSON payload. The emulator test checks ascending and descending range results against ASCII byte order, including punctuation, digits and both letter cases. [Cosmos indexing](https://learn.microsoft.com/en-us/cosmos-db/indexing)

Put and delete use create or etag-guarded writes. Conditions evaluate logical expiry first. Transactions read each item and guard the observed etag inside one partition batch. A check of a live item replaces the same contents and preserves its public version and timestamp. A check of a missing item creates then removes a marker in the batch. A check of an expired item can remove it with its observed etag. Another writer changing a guarded item makes the batch roll back. Azure limits the **serialized batch** to 2 MB, including guarded replacements. A transaction with 25 individually valid documents can exceed this limit and receives a storage error. [Transactional batch limits](https://learn.microsoft.com/en-us/azure/cosmos-db/transactional-batch)

The millisecond `expiresAt` field controls visibility, version resets and the query filter before paging. Per-item TTL counts seconds since Azure's last modification. Cleanup has a rounding allowance and uses the container's `defaultTtl: -1`. Expirations beyond Azure's maximum TTL retain logical expiry with physical TTL disabled. Production clocks should track wall time.

Use a flat Blob namespace for native lexicographic listing. Hierarchical namespaces give slash special ordering. Uploads use four 4 MiB buffers and web-stream downloads. Metadata names carry a leading letter and map dashes to underscores. Base64 values preserve leading and trailing spaces through HTTP headers. Blob service metadata has an aggregate 8 KiB limit. Use a dedicated container or prefix for these objects. [List Blobs](https://learn.microsoft.com/en-us/rest/api/storageservices/list-blobs)

Both SAS modes grant access to the requested blob. Managed identity uses a user delegation SAS. A shared account key signs a blob-scoped **service SAS**. An Azure account SAS could also authorize other blobs when reused with a different URL. SAS-only connections return null from `signedUrl`. A 403 requesting a delegation key also returns null. [Azure SAS types](https://learn.microsoft.com/en-us/azure/storage/common/storage-sas-overview/)

## Local verification

From the repository root, with Node 26, pnpm, Docker, curl and OpenSSL available, run:

```bash
packages/storage-azure/scripts/emulators.sh up
BOTYARD_TEST_AZURE=1 pnpm --filter @botyard/storage-azure test
pnpm --filter @botyard/storage-azure test
pnpm --filter @botyard/storage-azure typecheck
packages/storage-azure/scripts/emulators.sh down
```

Cosmos vNext listens on loopback port 18020 over TLS. The test worker trusts the public certificate from that local endpoint for its Cosmos suite. Azurite listens on loopback port 18021 over HTTP and accepts the SDK API version via `--skipApiVersionCheck`. The fixtures use public emulator keys. The helper removes its two labeled containers on `down`.

The shared suites exercise real SDK requests, etags, transactional rollback, expiry, paging and streaming. vNext has partial indexing support and limited authentication enforcement. Local results establish behavior for the tested keys and requests. They do not measure production RU charges, throttling, replication, RBAC, background TTL timing or managed-identity delegation. The explicit indexing policy, Strong consistency setting, SDK retries and Azure role assignments address those production differences. [vNext feature support](https://learn.microsoft.com/en-us/azure/cosmos-db/emulator-linux)
