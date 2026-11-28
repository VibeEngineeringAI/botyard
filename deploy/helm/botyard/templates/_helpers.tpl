{{- define "botyard.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "botyard.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else if contains (include "botyard.name" .) .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name (include "botyard.name" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "botyard.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
app.kubernetes.io/name: {{ include "botyard.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "botyard.selectorLabels" -}}
app.kubernetes.io/name: {{ include "botyard.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "botyard.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "botyard.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/* The Secret holding this release's secrets: the user's own, or the one the chart writes. */}}
{{- define "botyard.secretName" -}}
{{- default (include "botyard.fullname" .) .Values.auth.existingSecret -}}
{{- end -}}

{{- define "botyard.serverImage" -}}
{{- printf "%s:%s" .Values.image.server.repository (default .Chart.AppVersion .Values.image.server.tag) -}}
{{- end -}}

{{- define "botyard.webImage" -}}
{{- printf "%s:%s" .Values.image.web.repository (default .Chart.AppVersion .Values.image.web.tag) -}}
{{- end -}}

{{/* Fails the install early, with a sentence, when the values cannot work. */}}
{{- define "botyard.validate" -}}
{{- if not .Values.publicUrl -}}
{{- fail "publicUrl is required: the exact address people will open, e.g. https://botyard.example.com" -}}
{{- end -}}
{{- if not (regexMatch "^https?://[^/]+$" .Values.publicUrl) -}}
{{- fail (printf "publicUrl must be a scheme and host with no path or trailing slash (got %q)" .Values.publicUrl) -}}
{{- end -}}
{{- $docs := .Values.storage.documents.driver -}}
{{- $objs := .Values.storage.objects.driver -}}
{{- if not (has $docs (list "sqlite" "dynamodb" "firestore" "cosmos" "memory")) -}}
{{- fail (printf "storage.documents.driver %q is not one of sqlite, dynamodb, firestore, cosmos, memory" $docs) -}}
{{- end -}}
{{- if not (has $objs (list "fs" "s3" "gcs" "azure-blob" "memory")) -}}
{{- fail (printf "storage.objects.driver %q is not one of fs, s3, gcs, azure-blob, memory" $objs) -}}
{{- end -}}
{{- if gt (int .Values.server.replicas) 1 -}}
{{- if not .Values.server.allowMultipleReplicas -}}
{{- fail "server.replicas above 1 is not supported yet: bot computers run inside one server pod and requests for a computer on another pod are refused. Set server.allowMultipleReplicas=true to override." -}}
{{- end -}}
{{- if or (has $docs (list "sqlite" "memory")) (has $objs (list "fs" "memory")) -}}
{{- fail "Several server pods need shared storage: use dynamodb, firestore or cosmos for documents and s3, gcs or azure-blob for objects." -}}
{{- end -}}
{{- end -}}
{{- if and (eq $docs "dynamodb") (not .Values.storage.documents.dynamodb.table) -}}{{- fail "storage.documents.dynamodb.table is required" -}}{{- end -}}
{{- if and (eq $docs "cosmos") (not .Values.storage.documents.cosmos.endpoint) -}}{{- fail "storage.documents.cosmos.endpoint is required" -}}{{- end -}}
{{- if and (eq $objs "s3") (not .Values.storage.objects.s3.bucket) -}}{{- fail "storage.objects.s3.bucket is required" -}}{{- end -}}
{{- if and (eq $objs "gcs") (not .Values.storage.objects.gcs.bucket) -}}{{- fail "storage.objects.gcs.bucket is required" -}}{{- end -}}
{{- if and (eq $objs "azure-blob") (not .Values.storage.objects.azureBlob.container) -}}{{- fail "storage.objects.azureBlob.container is required" -}}{{- end -}}
{{- if and .Values.auth.oidc.enabled (or (not .Values.auth.oidc.issuer) (not .Values.auth.oidc.clientId)) -}}
{{- fail "auth.oidc.issuer and auth.oidc.clientId are required when auth.oidc.enabled is true" -}}
{{- end -}}
{{- if and (not .Values.auth.localLogin) (not .Values.auth.oidc.enabled) -}}
{{- fail "auth.localLogin can only be turned off when auth.oidc.enabled is true, or nobody could sign in" -}}
{{- end -}}
{{- if and .Values.ingress.enabled .Values.httpRoute.enabled -}}{{- fail "Enable either ingress or httpRoute, not both" -}}{{- end -}}
{{- end -}}

{{/*
The key that encrypts stored secrets: auth.secretKey, else the one already in the chart's Secret,
else a new random one. Keep a generated key for the life of the release: a new one would make
stored secrets unreadable. The result is cached for this render, so the Secret and the
Deployment's checksum see the same key even when a new one is generated.
*/}}
{{- define "botyard.secretKey" -}}
{{- $cache := .Values.auth -}}
{{- if not (hasKey $cache "__renderedSecretKey") -}}
{{- $key := .Values.auth.secretKey -}}
{{- if not $key -}}
{{- $existing := lookup "v1" "Secret" .Release.Namespace (include "botyard.fullname" .) -}}
{{- if and $existing $existing.data (index $existing.data "secret-key") -}}
{{- $key = index $existing.data "secret-key" | b64dec -}}
{{- else -}}
{{- $key = randAlphaNum 48 -}}
{{- end -}}
{{- end -}}
{{- $_ := set $cache "__renderedSecretKey" $key -}}
{{- end -}}
{{- index $cache "__renderedSecretKey" -}}
{{- end -}}

{{/* The stringData of the chart's Secret. */}}
{{- define "botyard.secretData" -}}
secret-key: {{ include "botyard.secretKey" . | quote }}
{{- with .Values.auth.adminPassword }}
admin-password: {{ . | quote }}
{{- end }}
{{- with .Values.auth.apiToken }}
api-token: {{ . | quote }}
{{- end }}
{{- with .Values.auth.oidc.clientSecret }}
oidc-client-secret: {{ . | quote }}
{{- end }}
{{- with .Values.storage.objects.s3.accessKeyId }}
aws-access-key-id: {{ . | quote }}
{{- end }}
{{- with .Values.storage.objects.s3.secretAccessKey }}
aws-secret-access-key: {{ . | quote }}
{{- end }}
{{- with ((.Values.computers.updateBackup | default dict).s3 | default dict).accessKeyId }}
backup-s3-access-key-id: {{ . | quote }}
{{- end }}
{{- with ((.Values.computers.updateBackup | default dict).s3 | default dict).secretAccessKey }}
backup-s3-secret-access-key: {{ . | quote }}
{{- end }}
{{- with .Values.storage.documents.cosmos.key }}
cosmos-key: {{ . | quote }}
{{- end }}
{{- with .Values.storage.objects.azureBlob.connectionString }}
azure-storage-connection-string: {{ . | quote }}
{{- end }}
{{- end -}}

{{/*
Changes whenever the chart's Secret changes, so the server pod restarts and reads the new values
(env from a Secret is read only when a container starts). Pod annotations are readable by anyone
who can list pods, so this is not a bare hash of the values, which could be guessed for a weak
password: the secret key, 48 random characters unless set by hand, is hashed in front of them.
*/}}
{{- define "botyard.secretChecksum" -}}
{{- printf "%s\n%s" (include "botyard.secretKey" .) (include "botyard.secretData" .) | sha256sum -}}
{{- end -}}
