{{- define "dopusk.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "dopusk.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{- define "dopusk.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "dopusk.labels" -}}
helm.sh/chart: {{ include "dopusk.chart" . }}
{{ include "dopusk.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "dopusk.selectorLabels" -}}
app.kubernetes.io/name: {{ include "dopusk.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "dopusk.componentLabels" -}}
{{ include "dopusk.labels" .root }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{- define "dopusk.componentSelectorLabels" -}}
{{ include "dopusk.selectorLabels" .root }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{- define "dopusk.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "dopusk.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{- define "dopusk.workerServiceAccountName" -}}
{{- $name := printf "%s-worker" (include "dopusk.fullname" .) -}}
{{- if eq $name (include "dopusk.serviceAccountName" .) -}}
{{- fail (printf "serviceAccount.name must differ from the worker ServiceAccount name %q" $name) -}}
{{- end -}}
{{- $name -}}
{{- end }}

{{- define "dopusk.migrateServiceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- printf "%s-migrate" (include "dopusk.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{- define "dopusk.image" -}}
{{- $tag := .Values.image.tag | default .Chart.AppVersion -}}
{{- printf "%s:%s" .Values.image.repository $tag -}}
{{- end }}

{{- define "dopusk.podSecurityContext" -}}
runAsNonRoot: true
runAsUser: 1000
runAsGroup: 1000
fsGroup: 1000
seccompProfile:
  type: RuntimeDefault
{{- end }}

{{- define "dopusk.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
runAsNonRoot: true
capabilities:
  drop:
    - ALL
{{- end }}

{{- define "dopusk.configYaml" -}}
env: production
app:
  baseUrl: {{ .Values.app.baseUrl | quote }}
db:
  urlEnv: {{ .Values.db.urlEnv | quote }}
  maxConnections: {{ .Values.db.maxConnections }}
auth:
  providers: {{- toYaml .Values.auth.providers | nindent 4 }}
  sessionSecretEnv: {{ .Values.auth.sessionSecretEnv | quote }}
  identitySystem: {{ .Values.auth.identitySystem | quote }}
  sessionLifetime: {{ .Values.auth.sessionLifetime | quote }}
systems:
  {{- if .Values.systems }}
  {{- range .Values.systems }}
  - code: {{ .code | quote }}
    name: {{ .name | quote }}
    type: {{ .type | quote }}
    connection:
      {{- if .connection }}
      {{- toYaml .connection | nindent 6 }}
      {{- else }} {}
      {{- end }}
    secrets:
      {{- if .secrets }}
      {{- toYaml .secrets | nindent 6 }}
      {{- else }} {}
      {{- end }}
    {{- if .secretExpiresAt }}
    secretExpiresAt: {{ .secretExpiresAt | quote }}
    {{- end }}
    {{- if hasKey . "mark" }}
    mark: {{ .mark }}
    {{- end }}
    reconcileCeiling: {{ .reconcileCeiling | default "observe" | quote }}
    {{- if .offboardingUnmanagedAccess }}
    offboardingUnmanagedAccess: {{ .offboardingUnmanagedAccess | quote }}
    {{- end }}
    {{- if and (hasKey . "reconcileRestoreDeletedAccounts") (not (kindIs "invalid" .reconcileRestoreDeletedAccounts)) }}
    reconcileRestoreDeletedAccounts: {{ .reconcileRestoreDeletedAccounts }}
    {{- end }}
  {{- end }}
  {{- else }} []
  {{- end }}
{{- if .Values.panelSystems.enabled }}
panelSystems:
  enabled: true
  secretsDir: {{ .Values.panelSystems.secretsDir | quote }}
  allowedHosts: {{- toYaml .Values.panelSystems.allowedHosts | nindent 4 }}
{{- end }}
{{- if .Values.mcp.allowedOrigins }}
mcp:
  allowedOrigins: {{- toYaml .Values.mcp.allowedOrigins | nindent 4 }}
{{- end }}
{{- if and .Values.http .Values.http.trustedProxies }}
http:
  trustedProxies: {{- toYaml .Values.http.trustedProxies | nindent 4 }}
{{- end }}
lifecycle:
  expiryEvery: {{ .Values.lifecycle.expiryEvery | quote }}
snapshot:
  interval: {{ .Values.snapshot.interval | quote }}
outbox:
  retryLimit: {{ .Values.outbox.retryLimit }}
  retryDelay: {{ .Values.outbox.retryDelay | quote }}
  retryDelayMax: {{ .Values.outbox.retryDelayMax | quote }}
observability:
  {{- if .Values.observability.otlpEndpoint }}
  otlpEndpoint: {{ .Values.observability.otlpEndpoint | quote }}
  {{- end }}
  metricsPort: {{ .Values.observability.metricsPort }}
notify:
  {{- $channels := dict }}
  channels:
    {{- if .Values.notify.channels }}
    {{- range .Values.notify.channels }}
    {{- $_ := set $channels .name true }}
    - name: {{ .name | quote }}
      adapter: {{ .adapter | quote }}
      {{- if .webhookUrlEnv }}
      webhookUrlEnv: {{ .webhookUrlEnv | quote }}
      {{- end }}
    {{- end }}
    {{- else }} []
    {{- end }}
  routes:
    {{- $routes := dict }}
    {{- range $event, $channel := .Values.notify.routes }}
    {{- if ne $channel nil }}
    {{- if not (hasKey $channels $channel) }}
    {{- fail (printf "notify.routes[%q] references unknown channel %q" $event $channel) }}
    {{- end }}
    {{- $_ := set $routes $event $channel }}
    {{- end }}
    {{- end }}
    {{- toYaml $routes | nindent 4 }}
  {{- if .Values.notify.email.enabled }}
  {{- $smtp := .Values.notify.email.smtp }}
  email:
    enabled: true
    from: {{ .Values.notify.email.from | quote }}
    smtp:
      host: {{ $smtp.host | quote }}
      port: {{ $smtp.port }}
      security: {{ $smtp.security | quote }}
      {{- if $smtp.user }}
      user: {{ $smtp.user | quote }}
      {{- else if $smtp.userEnv }}
      userEnv: {{ $smtp.userEnv | quote }}
      {{- end }}
      {{- if or $smtp.user $smtp.userEnv }}
      passwordEnv: {{ .Values.secrets.worker.smtp.envName | quote }}
      {{- end }}
  {{- end }}
{{- end }}

{{- define "dopusk.configMapData" -}}
DOPUSK_ENV: "production"
DOPUSK_CONFIG: "/etc/dopusk/config.yaml"
DOPUSK_VERSION: {{ .Values.image.tag | default .Chart.AppVersion | quote }}
DOPUSK_DEPLOYMENT: "helm"
{{- if not .Values.telemetry.enabled }}
DOPUSK_TELEMETRY: "off"
{{- end }}
{{- if .Values.bootstrapAdmin }}
DOPUSK_BOOTSTRAP_ADMIN: {{ .Values.bootstrapAdmin | quote }}
{{- end }}
{{- if .Values.reconcileCeiling }}
DOPUSK_RECONCILE_CEILING: {{ .Values.reconcileCeiling | quote }}
{{- end }}
config.yaml: |
{{ include "dopusk.configYaml" . | indent 2 }}
{{- end }}

{{- define "dopusk.commonEnv" -}}
{{- $cmName := .configMapName -}}
- name: DOPUSK_ENV
  valueFrom:
    configMapKeyRef:
      name: {{ $cmName }}
      key: DOPUSK_ENV
- name: DOPUSK_CONFIG
  valueFrom:
    configMapKeyRef:
      name: {{ $cmName }}
      key: DOPUSK_CONFIG
- name: DOPUSK_VERSION
  valueFrom:
    configMapKeyRef:
      name: {{ $cmName }}
      key: DOPUSK_VERSION
- name: DOPUSK_DEPLOYMENT
  valueFrom:
    configMapKeyRef:
      name: {{ $cmName }}
      key: DOPUSK_DEPLOYMENT
{{- if not .root.Values.telemetry.enabled }}
- name: DOPUSK_TELEMETRY
  valueFrom:
    configMapKeyRef:
      name: {{ $cmName }}
      key: DOPUSK_TELEMETRY
{{- end }}
{{- if and .includeBootstrapAdmin .root.Values.bootstrapAdmin }}
- name: DOPUSK_BOOTSTRAP_ADMIN
  valueFrom:
    configMapKeyRef:
      name: {{ $cmName }}
      key: DOPUSK_BOOTSTRAP_ADMIN
{{- end }}
{{- if and .includeReconcileCeiling .root.Values.reconcileCeiling }}
- name: DOPUSK_RECONCILE_CEILING
  valueFrom:
    configMapKeyRef:
      name: {{ $cmName }}
      key: DOPUSK_RECONCILE_CEILING
{{- end }}
{{- end }}

{{- define "dopusk.netpolIngressRule" -}}
- ports:
    - protocol: TCP
      port: {{ .port }}
  from:
    {{- toYaml .from | nindent 4 }}
{{- end }}

{{- define "dopusk.netpolEgressRule" -}}
{{- $target := .target -}}
{{- $hasPeer := or (and $target.namespaceSelector (gt (len $target.namespaceSelector) 0)) (and $target.podSelector (gt (len $target.podSelector) 0)) (and $target.ipBlock (gt (len $target.ipBlock) 0)) -}}
{{- if and .name (not $hasPeer) }}
{{- fail (printf "networkPolicy.%s needs a destination: set podSelector, namespaceSelector or ipBlock (for example ipBlock.cidr: 198.51.100.10/32), or set networkPolicy.enabled=false. Without one the rule would allow any address on the port." .name) }}
{{- end }}
{{- if $hasPeer }}
- to:
    {{- if and $target.ipBlock (gt (len $target.ipBlock) 0) }}
    - ipBlock:
        {{- toYaml $target.ipBlock | nindent 8 }}
    {{- end }}
    {{- if or (and $target.namespaceSelector (gt (len $target.namespaceSelector) 0)) (and $target.podSelector (gt (len $target.podSelector) 0)) }}
    -
      {{- if and $target.namespaceSelector (gt (len $target.namespaceSelector) 0) }}
      namespaceSelector:
        {{- toYaml $target.namespaceSelector | nindent 8 }}
      {{- end }}
      {{- if and $target.podSelector (gt (len $target.podSelector) 0) }}
      podSelector:
        {{- toYaml $target.podSelector | nindent 8 }}
      {{- end }}
    {{- end }}
  {{- if $target.ports }}
  ports:
    {{- range $target.ports }}
    - protocol: TCP
      port: {{ . }}
    {{- end }}
  {{- end }}
{{- else if $target.ports }}
- ports:
    {{- range $target.ports }}
    - protocol: TCP
      port: {{ . }}
    {{- end }}
{{- end }}
{{- end }}

{{- define "dopusk.netpolDnsRule" -}}
{{- $hasNs := and .namespaceSelector (gt (len .namespaceSelector) 0) -}}
{{- $hasPod := and .podSelector (gt (len .podSelector) 0) -}}
{{- if or $hasNs $hasPod }}
- to:
    -
      {{- if $hasNs }}
      namespaceSelector:
        {{- toYaml .namespaceSelector | nindent 8 }}
      {{- end }}
      {{- if $hasPod }}
      podSelector:
        {{- toYaml .podSelector | nindent 8 }}
      {{- end }}
  ports:
    - protocol: UDP
      port: 53
    - protocol: TCP
      port: 53
{{- else }}
- ports:
    - protocol: UDP
      port: 53
    - protocol: TCP
      port: 53
{{- end }}
{{- end }}

{{- define "dopusk.extraEnv" -}}
{{- range . }}
{{- if eq .name "DOPUSK_TELEMETRY" }}
{{- fail "Use telemetry.enabled to turn off usage reports in the chart" }}
{{- end }}
{{- if has .name (list "DOPUSK_ENV" "DOPUSK_CONFIG" "DOPUSK_CLOCK_FILE") }}
{{- fail (printf "extraEnv must not set %s: the chart pins it (production only, no clock offset)" .name) }}
{{- end }}
{{- end }}
{{- toYaml . }}
{{- end }}

{{- define "dopusk.workerSecretEnvNames" -}}
{{- $names := dict -}}
{{- range .Values.systems -}}
  {{- range $_, $envName := .secrets -}}
    {{- $_ := set $names $envName true -}}
  {{- end -}}
{{- end -}}
{{- range .Values.notify.channels -}}
  {{- if .webhookUrlEnv -}}
    {{- $_ := set $names .webhookUrlEnv true -}}
  {{- end -}}
{{- end -}}
{{- keys $names | sortAlpha | toJson -}}
{{- end }}

{{- define "dopusk.secretData" -}}
{{- $data := .data | default dict -}}
{{- range .required }}
{{- if not (index $data .) }}
{{- fail (printf "secrets.create is true: %s.stringData must carry a value for the key %s" $.path .) }}
{{- end }}
{{- end }}
{{- range $key, $value := $data }}
{{ $key }}: {{ $value | quote }}
{{- end }}
{{- end }}

{{- define "dopusk.smtpSecretActive" -}}
{{- if and .Values.notify.email.enabled .Values.secrets.worker.smtp.enabled -}}true{{- end -}}
{{- end }}
