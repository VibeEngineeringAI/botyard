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

{{/*
The runner pods' image: image.runner, falling back to image.server field by field. Pin
image.runner.tag so a new image.server.tag (an API-only deploy) leaves the runner StatefulSet alone.
*/}}
{{- define "botyard.runnerImage" -}}
{{- $img := .Values.image.runner | default dict -}}
{{- $repo := $img.repository | default .Values.image.server.repository -}}
{{- $tag := $img.tag | default .Values.image.server.tag | default .Chart.AppVersion -}}
{{- printf "%s:%s" $repo $tag -}}
{{- end -}}

{{- define "botyard.runnerImagePullPolicy" -}}
{{- $img := .Values.image.runner | default dict -}}
{{- $img.pullPolicy | default .Values.image.server.pullPolicy -}}
{{- end -}}

{{- define "botyard.webImage" -}}
{{- printf "%s:%s" .Values.image.web.repository (default .Chart.AppVersion .Values.image.web.tag) -}}
{{- end -}}

{{/*
Upgrading: use `helm upgrade --reset-then-reuse-values` (Helm 3.14+) rather than --reuse-values,
so keys added to this chart since the release was installed get their defaults.
*/}}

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
{{- $strategy := toString (.Values.server.updateStrategy | default "") -}}
{{- if not (has $strategy (list "" "Recreate" "RollingUpdate")) -}}
{{- fail (printf "server.updateStrategy %q is not one of \"\" (automatic), Recreate, RollingUpdate" $strategy) -}}
{{- end -}}
{{- if and (eq $strategy "RollingUpdate") (le (int .Values.server.replicas) 1) -}}
{{- fail "server.updateStrategy RollingUpdate cannot work with one server replica: the pod's BOTYARD_HOST_ID is fixed (the release name, with or without runner.enabled), so the surge pod's coordinator refuses to start (\"Another coordinator is using this host id\") while the old pod holds that id, and a rollout with maxUnavailable 0 never finishes. Leave server.updateStrategy empty (Recreate) or set Recreate." -}}
{{- end -}}
{{- $landlock := toString (.Values.computers.landlock | default "best-effort") -}}
{{- if not (has $landlock (list "off" "required" "best-effort")) -}}
{{- fail (printf "computers.landlock %q is not one of off, required, best-effort" $landlock) -}}
{{- end -}}
{{- $runnerStrategy := toString (dig "updateStrategy" "type" "OnDelete" (.Values.runner | default dict)) -}}
{{- if not (has $runnerStrategy (list "OnDelete" "RollingUpdate")) -}}
{{- fail (printf "runner.updateStrategy.type %q is not one of OnDelete, RollingUpdate" $runnerStrategy) -}}
{{- end -}}
{{- /* The runner and API refuse BOTYARD_*_DETACH_GRACE_MS above 1 800 000 (30 minutes, the longest
     runner lease), so catch it here rather than as a runner crash loop. Whole seconds only:
     int would silently truncate 1.5 or "abc". */ -}}
{{- $grace := .Values.runner.detachGraceSeconds -}}
{{- if not (kindIs "invalid" $grace) -}}
{{- if not (regexMatch "^-?[0-9]+$" (toString $grace)) -}}
{{- fail (printf "runner.detachGraceSeconds must be a whole number of seconds from 0 to 1800 (got %v)" $grace) -}}
{{- end -}}
{{- if or (lt (int64 $grace) 0) (gt (int64 $grace) 1800) -}}
{{- fail (printf "runner.detachGraceSeconds must be from 0 to 1800 (30 minutes, the longest runner lease the runner and API accept); got %v" $grace) -}}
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
{{- if and .Values.httpRoute.enabled (empty .Values.httpRoute.parentRefs) -}}
{{- fail "httpRoute.parentRefs is required when httpRoute.enabled is true, e.g. [{name: my-gateway, namespace: gateway}]: a route with no parent is never served" -}}
{{- end -}}
{{- if and (eq $docs "sqlite") (not .Values.persistence.enabled) -}}
{{- fail "storage.documents.driver sqlite needs persistence.enabled: on an emptyDir every record is lost when the pod restarts. Enable persistence or use dynamodb, firestore or cosmos." -}}
{{- end -}}
{{- if and (eq $objs "fs") (not .Values.persistence.enabled) -}}
{{- fail "storage.objects.driver fs needs persistence.enabled: on an emptyDir every snapshot and file is lost when the pod restarts. Enable persistence or use s3, gcs or azure-blob." -}}
{{- end -}}
{{- if not (has (toString .Values.computers.provider) (list "unkernel" "mock")) -}}
{{- fail (printf "computers.provider %q is not one of unkernel, mock" (toString .Values.computers.provider)) -}}
{{- end -}}
{{- $rawVcpus := .Values.computers.alpineVcpus -}}
{{- $vcpus := 4 -}}
{{- if not (kindIs "invalid" $rawVcpus) -}}
{{- if not (regexMatch "^-?[0-9]+$" (toString $rawVcpus)) -}}
{{- fail (printf "computers.alpineVcpus must be a whole number from 1 to 16 (got %v)" $rawVcpus) -}}
{{- end -}}
{{- $vcpus = int $rawVcpus -}}
{{- end -}}
{{- if or (lt $vcpus 1) (gt $vcpus 16) -}}
{{- fail (printf "computers.alpineVcpus must be a whole number from 1 to 16 (got %v)" $rawVcpus) -}}
{{- end -}}
{{- $sep := .Values.computers.separateVolume | default dict -}}
{{- if $sep.enabled -}}
{{- if not (has (toString $sep.type) (list "persistentVolumeClaim" "emptyDir")) -}}
{{- fail (printf "computers.separateVolume.type %q is not one of persistentVolumeClaim, emptyDir" (toString $sep.type)) -}}
{{- end -}}
{{- if .Values.runner.enabled -}}
{{- fail "computers.separateVolume is for the single-pod layout; with runner.enabled the disks live on runner.persistence" -}}
{{- end -}}
{{- end -}}
{{- if .Values.runner.enabled -}}
{{- if has $objs (list "fs" "memory") -}}
{{- fail (printf "runner.enabled needs a shared object store for computer snapshots (s3, gcs or azure-blob); storage.objects.driver %q lives inside the server pod" $objs) -}}
{{- end -}}
{{- if eq $docs "memory" -}}
{{- fail "runner.enabled does not work with storage.documents.driver memory: the API and runners would not share computer state across restarts" -}}
{{- end -}}
{{- if lt (int .Values.runner.replicas) 1 -}}
{{- fail "runner.replicas must be at least 1 when runner.enabled is true" -}}
{{- end -}}
{{- end -}}
{{- if lt (int (include "botyard.shutdownTimeoutMs" (dict "grace" .Values.server.terminationGracePeriodSeconds "sleep" .Values.server.preStopSleepSeconds "explicit" .Values.server.shutdownTimeoutMs))) 10000 -}}
{{- fail "server.terminationGracePeriodSeconds leaves under 10 s to shut down after preStopSleepSeconds and a 15 s margin; raise it (default 120)" -}}
{{- end -}}
{{- if .Values.backup.enabled -}}
{{- if ne $docs "sqlite" -}}{{- fail "backup.enabled backs up the SQLite file; with another documents driver use that service's own backups" -}}{{- end -}}
{{- if not .Values.backup.s3.bucket -}}{{- fail "backup.s3.bucket is required when backup.enabled is true" -}}{{- end -}}
{{- end -}}
{{- $obs := .Values.observability | default dict -}}
{{- $log := $obs.logging | default dict -}}
{{- $logFormat := toString ($log.format | default "json") -}}
{{- if not (has $logFormat (list "json" "pretty")) -}}
{{- fail (printf "observability.logging.format %q is not one of json, pretty" $logFormat) -}}
{{- end -}}
{{- $logLevel := toString ($log.level | default "info") -}}
{{- if not (has $logLevel (list "debug" "info" "warn" "error")) -}}
{{- fail (printf "observability.logging.level %q is not one of debug, info, warn, error" $logLevel) -}}
{{- end -}}
{{- $audit := $obs.audit | default dict -}}
{{- $retention := $audit.retentionDays -}}
{{- if not (kindIs "invalid" $retention) -}}
{{- if not (regexMatch "^-?[0-9]+$" (toString $retention)) -}}
{{- fail (printf "observability.audit.retentionDays must be a whole number of days from 1 to 3650 (got %v)" $retention) -}}
{{- end -}}
{{- if or (lt (int64 $retention) 1) (gt (int64 $retention) 3650) -}}
{{- fail (printf "observability.audit.retentionDays must be from 1 to 3650 (got %v)" $retention) -}}
{{- end -}}
{{- end -}}
{{- $metrics := $obs.metrics | default dict -}}
{{- $sm := $metrics.serviceMonitor | default dict -}}
{{- if and $sm.enabled (not $metrics.enabled) -}}
{{- fail "observability.metrics.serviceMonitor.enabled requires observability.metrics.enabled to be true" -}}
{{- end -}}
{{- if $metrics.enabled -}}
{{- $mport := $metrics.port | default 9090 -}}
{{- if not (regexMatch "^[0-9]+$" (toString $mport)) -}}
{{- fail (printf "observability.metrics.port must be a TCP port from 1 to 65535 (got %v)" $mport) -}}
{{- end -}}
{{- if or (lt (int64 $mport) 1) (gt (int64 $mport) 65535) (eq (int64 $mport) 8787) -}}
{{- fail (printf "observability.metrics.port must be from 1 to 65535 and different from 8787 (got %v)" $mport) -}}
{{- end -}}
{{- end -}}
{{- $otel := $obs.otel | default dict -}}
{{- if $otel.enabled -}}
{{- if not (or $otel.endpoint $otel.tracesEndpoint $otel.metricsEndpoint) -}}
{{- fail "observability.otel.enabled requires at least one of observability.otel.endpoint, tracesEndpoint or metricsEndpoint" -}}
{{- end -}}
{{- end -}}
{{- if not (or (kindIs "invalid" $otel.tracesSamplerArg) (eq (toString $otel.tracesSamplerArg) "")) -}}
{{- $sampler := toString $otel.tracesSamplerArg -}}
{{- if not (regexMatch "^(0(\\.[0-9]+)?|1(\\.0+)?)$" $sampler) -}}
{{- fail (printf "observability.otel.tracesSamplerArg must be a number from 0.0 to 1.0 (got %v)" $otel.tracesSamplerArg) -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
Milliseconds the server may spend shutting down: an explicit value, or the grace period minus
the preStop sleep minus a 15 s margin so the kubelet never SIGKILLs a snapshot in progress.
Takes (dict "grace" N "sleep" N "explicit" V).
*/}}
{{- define "botyard.shutdownTimeoutMs" -}}
{{- if .explicit -}}
{{- int .explicit -}}
{{- else -}}
{{- mul (sub (sub (int .grace) (int (.sleep | default 0))) 15) 1000 -}}
{{- end -}}
{{- end -}}

{{/*
The update strategy of the server Deployment. botyard.validate refuses an explicit RollingUpdate
where it would deadlock (one replica, fixed host id).
*/}}
{{- define "botyard.serverStrategy" -}}
{{- $docs := .Values.storage.documents.driver -}}
{{- $sep := .Values.computers.separateVolume | default dict -}}
{{- $rwo := and .Values.persistence.enabled (eq .Values.persistence.accessMode "ReadWriteOnce") -}}
{{- $sepRwo := and (not .Values.runner.enabled) $sep.enabled (eq (toString $sep.type) "persistentVolumeClaim") (eq (toString $sep.accessMode) "ReadWriteOnce") -}}
{{- /* One replica runs its coordinator under a fixed BOTYARD_HOST_ID (the release name), whether
     computers run in the pod, on runners (the API still owns the host lease) or are mocked: a
     surge pod's coordinator throws "Another coordinator is using this host id" and never becomes
     ready, so a RollingUpdate with maxUnavailable 0 would deadlock. */ -}}
{{- $fixedHostId := le (int .Values.server.replicas) 1 -}}
{{- if $fixedHostId -}}
Recreate
{{- else if .Values.server.updateStrategy -}}
{{- .Values.server.updateStrategy -}}
{{- else if or $rwo (eq $docs "sqlite") $sepRwo -}}
Recreate
{{- else -}}
RollingUpdate
{{- end -}}
{{- end -}}

{{/* The Secret holding the runner token, its only secret. */}}
{{- define "botyard.runnerSecretName" -}}
{{- default (printf "%s-runner" (include "botyard.fullname" .)) .Values.runner.existingSecret -}}
{{- end -}}

{{/* Comma-separated stable addresses of every runner pod, for BOTYARD_RUNNER_URLS. */}}
{{- define "botyard.runnerUrls" -}}
{{- $fullname := include "botyard.fullname" . -}}
{{- $urls := list -}}
{{- range $i := until (int .Values.runner.replicas) -}}
{{- $urls = append $urls (printf "http://%s-runner-%d.%s-runner.%s.svc.%s:%d" $fullname $i $fullname $.Release.Namespace $.Values.clusterDomain (int $.Values.runner.port)) -}}
{{- end -}}
{{- join "," $urls -}}
{{- end -}}

{{/*
Hash of the values that feed the chart-written Secret, so pods restart when one changes. The
generated secret-key is left out: it never changes after install, and hashing a fresh random
value would restart the pod on every render.
*/}}
{{- define "botyard.secretInputsChecksum" -}}
{{- $s3 := .Values.storage.objects.s3 -}}
{{- $otel := dig "otel" (dict) (.Values.observability | default dict) -}}
{{- dict "secretKey" .Values.auth.secretKey "secretKeys" (.Values.auth.secretKeys | default "") "secretKeyPrevious" (.Values.auth.secretKeyPrevious | default "") "adminPassword" .Values.auth.adminPassword "apiToken" .Values.auth.apiToken "oidc" .Values.auth.oidc.clientSecret "otelHeaders" ($otel.headers | default "") "s3id" $s3.accessKeyId "s3key" $s3.secretAccessKey "cosmos" .Values.storage.documents.cosmos.key "azure" .Values.storage.objects.azureBlob.connectionString "runner" .Values.runner.token | toJson | sha256sum -}}
{{- end -}}

{{/*
Egress rules shared by the server and runner policies: DNS anywhere in the cluster, then the
whole internet except cloud metadata and the blocked ranges. Takes (dict "ctx" $ "extra" list).
*/}}
{{- define "botyard.egressRules" -}}
{{- $ctx := .ctx -}}
{{- $v4 := list -}}
{{- $v6 := list -}}
{{- $gke := hasKey ($ctx.Values.serviceAccount.annotations | default dict) "iam.gke.io/gcp-service-account" -}}
{{- if not (or $ctx.Values.networkPolicy.egress.allowMetadata $gke) -}}
{{- $v4 = concat $v4 (list "169.254.169.254/32" "168.63.129.16/32") -}}
{{- $v6 = append $v6 "fd00:ec2::254/128" -}}
{{- end -}}
{{- range concat ($ctx.Values.networkPolicy.egress.blockCidrs | default list) (.extra | default list) -}}
{{- if contains ":" . -}}{{- $v6 = append $v6 . -}}{{- else -}}{{- $v4 = append $v4 . -}}{{- end -}}
{{- end }}
- ports:
    - { port: 53, protocol: UDP }
    - { port: 53, protocol: TCP }
  to:
    - namespaceSelector: {}
      podSelector:
        matchLabels:
          k8s-app: kube-dns
- to:
    - ipBlock:
        cidr: 0.0.0.0/0
        {{- with uniq $v4 }}
        except:
          {{- toYaml . | nindent 10 }}
        {{- end }}
    - ipBlock:
        cidr: ::/0
        {{- with uniq $v6 }}
        except:
          {{- toYaml . | nindent 10 }}
        {{- end }}
{{- end -}}

{{/*
Object-store settings, for the server ConfigMap only. Runners never reach the object store:
snapshots stream over HTTP to and from the API pod, so runner pods get neither these settings
nor any object-store credentials.
*/}}
{{- define "botyard.objectsEnv" -}}
{{- $docs := .Values.storage.documents -}}
{{- $objs := .Values.storage.objects }}
BOTYARD_OBJECTS: {{ $objs.driver | quote }}
{{- $region := default $docs.dynamodb.region $objs.s3.region }}
{{- if and $region (or (eq $docs.driver "dynamodb") (eq $objs.driver "s3")) }}
AWS_REGION: {{ $region | quote }}
{{- else if eq $objs.driver "s3" }}
# S3-compatible stores ignore the region, but the AWS SDK insists on one.
AWS_REGION: us-east-1
{{- end }}
{{- if eq $objs.driver "s3" }}
BOTYARD_S3_BUCKET: {{ $objs.s3.bucket | quote }}
{{- with $objs.s3.prefix }}
BOTYARD_S3_PREFIX: {{ . | quote }}
{{- end }}
{{- with $objs.s3.endpoint }}
BOTYARD_S3_ENDPOINT: {{ . | quote }}
{{- end }}
{{- if $objs.s3.forcePathStyle }}
BOTYARD_S3_FORCE_PATH_STYLE: "1"
{{- end }}
{{- if $objs.s3.createBucket }}
BOTYARD_S3_CREATE_BUCKET: "1"
{{- end }}
{{- end }}
{{- if eq $objs.driver "gcs" }}
BOTYARD_GCS_BUCKET: {{ $objs.gcs.bucket | quote }}
{{- with $objs.gcs.prefix }}
BOTYARD_GCS_PREFIX: {{ . | quote }}
{{- end }}
{{- end }}
{{- if eq $objs.driver "azure-blob" }}
BOTYARD_AZURE_BLOB_CONTAINER: {{ $objs.azureBlob.container | quote }}
{{- with $objs.azureBlob.accountUrl }}
BOTYARD_AZURE_STORAGE_ACCOUNT_URL: {{ . | quote }}
{{- end }}
{{- if $objs.azureBlob.create }}
BOTYARD_AZURE_BLOB_CREATE: "1"
{{- end }}
{{- end }}
{{- end -}}

{{/* BOTYARD_*_DETACH_GRACE_MS from runner.detachGraceSeconds (default 300; 0 is kept). */}}
{{- define "botyard.detachGraceMs" -}}
{{- $s := .Values.runner.detachGraceSeconds -}}
{{- if kindIs "invalid" $s -}}{{- $s = 300 -}}{{- end -}}
{{- mul (int $s) 1000 -}}
{{- end -}}

{{/*
The Landlock worker settings, for any pod that runs VMs (single-pod server, runners). The server
image sets BOTYARD_LANDLOCK_WORKER=best-effort by default, so "off" must be written out to
override it. computers.provider mock runs no VM worker and refuses any worker launcher at startup:
it always gets "off" and no BOTYARD_LANDLOCK_MODE.
*/}}
{{- define "botyard.landlockEnv" -}}
{{- $mode := toString (.Values.computers.landlock | default "best-effort") -}}
{{- if or (eq $mode "off") (eq (toString .Values.computers.provider) "mock") -}}
BOTYARD_LANDLOCK_WORKER: "off"
{{- else -}}
BOTYARD_LANDLOCK_WORKER: "/usr/local/libexec/botyard-landlock-worker"
BOTYARD_LANDLOCK_MODE: {{ $mode | quote }}
{{- end -}}
{{- end -}}

{{/* Structured logging settings shared by the server and runner ConfigMaps. */}}
{{- define "botyard.loggingEnv" -}}
{{- $log := dig "logging" (dict) (.Values.observability | default dict) -}}
BOTYARD_LOG_FORMAT: {{ $log.format | default "json" | quote }}
BOTYARD_LOG_LEVEL: {{ $log.level | default "info" | quote }}
{{- end -}}

{{/*
Non-secret OpenTelemetry OTLP settings for server and runner ConfigMaps.
OTEL_EXPORTER_OTLP_HEADERS is sensitive and is NEVER placed in a ConfigMap; it is wired via Secret.
Takes (dict "ctx" . "serviceName" "...").
*/}}
{{- define "botyard.otelEnv" -}}
{{- $otel := dig "otel" (dict) (.ctx.Values.observability | default dict) -}}
OTEL_SERVICE_NAME: {{ .serviceName | quote }}
{{- with $otel.endpoint }}
OTEL_EXPORTER_OTLP_ENDPOINT: {{ . | quote }}
{{- end }}
{{- with $otel.tracesEndpoint }}
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: {{ . | quote }}
{{- end }}
{{- with $otel.metricsEndpoint }}
OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: {{ . | quote }}
{{- end }}
{{- with $otel.resourceAttributes }}
OTEL_RESOURCE_ATTRIBUTES: {{ . | quote }}
{{- end }}
{{- if not (or (kindIs "invalid" $otel.tracesSamplerArg) (eq (toString $otel.tracesSamplerArg) "")) }}
OTEL_TRACES_SAMPLER_ARG: {{ $otel.tracesSamplerArg | toString | quote }}
{{- end }}
{{- end -}}

{{/* Computer limits shared by the server and runner ConfigMaps. */}}
{{- define "botyard.computersEnv" -}}
BOTYARD_COMPUTERS: {{ .Values.computers.provider | quote }}
BOTYARD_ALPINE_VCPUS: {{ .Values.computers.alpineVcpus | default 4 | quote }}
BOTYARD_COMPUTER_MAX_MEMORY_MIB: {{ .Values.computers.maxMemoryMiB | quote }}
# The default is repeated here so an upgrade with --reuse-values, which has no value for a key
# added after the release was installed, still renders a number.
BOTYARD_COMPUTER_MAX_DISK_MIB: {{ .Values.computers.maxDiskMiB | default 5120 | quote }}
BOTYARD_COMPUTER_MIN_FREE_MIB: {{ .Values.computers.minFreeMiB | default 1024 | quote }}
BOTYARD_COMPUTER_MAX_RECORDS: {{ .Values.computers.maxRecords | quote }}
{{- with .Values.computers.netAllow }}
BOTYARD_COMPUTER_NET_ALLOW: {{ join "," . | quote }}
{{- end }}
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
{{- with .Values.auth.secretKeys }}
secret-keys: {{ . | quote }}
{{- end }}
{{- with .Values.auth.secretKeyPrevious }}
secret-key-previous: {{ . | quote }}
{{- end }}
{{- with .Values.auth.adminPassword }}
admin-password: {{ . | quote }}
{{- end }}
{{- with .Values.auth.apiToken }}
api-token: {{ . | quote }}
{{- end }}
{{- with .Values.auth.oidc.clientSecret }}
oidc-client-secret: {{ . | quote }}
{{- end }}
{{- $otel := dig "otel" (dict) (.Values.observability | default dict) }}
{{- if and $otel.headers (not $otel.existingSecret) }}
otel-otlp-headers: {{ $otel.headers | quote }}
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

{{/*
catalogItems entry checks and names. Called with (list $ entry).
The ConfigMap is the chart's own (<fullname>-catalog-<id>) for `item`, or the one named by `configMap`.
The volume takes the ConfigMap's name, so a ConfigMap first mounted by hand keeps its volume.
*/}}
{{- define "botyard.catalogEntry" -}}
{{- $entry := index . 1 -}}
{{- if not (regexMatch "^[a-z0-9][a-z0-9-]{1,62}$" (toString $entry.id)) -}}
{{- fail (printf "catalogItems: id %q must be lowercase letters, digits and dashes (2-63 characters)" (toString $entry.id)) -}}
{{- end -}}
{{- if eq (empty $entry.item) (empty $entry.configMap) -}}
{{- fail (printf "catalogItems: %s needs exactly one of item or configMap" $entry.id) -}}
{{- end -}}
{{- if and $entry.item $entry.item.id (ne (toString $entry.item.id) (toString $entry.id)) -}}
{{- fail (printf "catalogItems: %s has item.id %q; they must match" $entry.id (toString $entry.item.id)) -}}
{{- end -}}
{{- end -}}

{{- define "botyard.catalogConfigMap" -}}
{{- $root := index . 0 -}}
{{- $entry := index . 1 -}}
{{- include "botyard.catalogEntry" . -}}
{{- if $entry.configMap -}}
{{- $entry.configMap -}}
{{- else -}}
{{- printf "%s-catalog-%s" (include "botyard.fullname" $root) $entry.id | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "botyard.catalogVolume" -}}
{{- $name := include "botyard.catalogConfigMap" . -}}
{{- if not (regexMatch "^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$" $name) -}}
{{- fail (printf "catalogItems: ConfigMap name %q must be a DNS label (no dots, at most 63 characters)" $name) -}}
{{- end -}}
{{- $name -}}
{{- end -}}
