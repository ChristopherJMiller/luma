{{/*
Luma's object names are fixed (luma-core, luma-conductor, ...): one release
per namespace, and the programs' defaults (C6) name these Services.
*/}}

{{/* Labels on every object. */}}
{{- define "luma.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
app.kubernetes.io/name: luma
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/* Selector labels of one component: (dict "ctx" $ "component" "core"). */}}
{{- define "luma.selectorLabels" -}}
app.kubernetes.io/name: luma
app.kubernetes.io/instance: {{ .ctx.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{/* Labels of one component's objects and pods. */}}
{{- define "luma.componentLabels" -}}
{{ include "luma.labels" .ctx }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{/*
An image reference: (dict "ctx" $ "image" .Values.core.image).
repository:tag, tag defaulting to the chart's appVersion, then @digest when
a digest is set.
*/}}
{{- define "luma.image" -}}
{{- $tag := .image.tag | default .ctx.Chart.AppVersion -}}
{{- if .image.digest -}}
{{- printf "%s:%s@%s" .image.repository $tag .image.digest -}}
{{- else -}}
{{- printf "%s:%s" .image.repository $tag -}}
{{- end -}}
{{- end }}

{{/* PSS restricted, pod level. The images run as 65532 (distroless nonroot). */}}
{{- define "luma.podSecurityContext" -}}
runAsNonRoot: true
runAsUser: 65532
runAsGroup: 65532
fsGroup: 65532
seccompProfile:
  type: RuntimeDefault
{{- end }}

{{/* PSS restricted, container level. */}}
{{- define "luma.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
runAsNonRoot: true
capabilities:
  drop: [ALL]
seccompProfile:
  type: RuntimeDefault
{{- end }}

{{/* Placement of one component: (dict "v" .Values.core). */}}
{{- define "luma.placement" -}}
{{- with .v.nodeSelector }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .v.tolerations }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .v.affinity }}
affinity:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end }}

{{/*
The database env of Core and the conductor: (dict "ctx" $ "secret" <name>).
PGUSER and PGPASSWORD come from the Zalando operator's key names.
*/}}
{{- define "luma.pgEnv" -}}
{{- $db := .ctx.Values.core.database -}}
- name: PGHOST
  value: {{ required "core.database.host is required" $db.host | quote }}
- name: PGPORT
  value: {{ $db.port | int | quote }}
- name: PGDATABASE
  value: {{ $db.name | quote }}
- name: PGSSLMODE
  value: {{ $db.sslmode | quote }}
- name: PGUSER
  valueFrom:
    secretKeyRef:
      name: {{ .secret }}
      key: username
- name: PGPASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ .secret }}
      key: password
{{- end }}

{{/* LUMA_INTERNAL_PRINCIPALS (C6): Core's internal callers, by service account. */}}
{{- define "luma.internalPrincipals" -}}
{{- $sa := printf "system:serviceaccount:%s" .Release.Namespace -}}
{{- printf "conductor=%s:luma-conductor,evals=%s:luma-evals,reconcile=%s:luma-usage-reconcile" $sa $sa $sa -}}
{{- end }}

{{/* Replicas of a serving Deployment: 0 when shed. (dict "ctx" $ "n" 1). */}}
{{- define "luma.replicas" -}}
{{- if .ctx.Values.shed }}0{{ else }}{{ .n | int }}{{ end -}}
{{- end }}

{{/*
The gateway config: files/agentgateway.yaml (the canonical file, a copy of
test/gateway/agentgateway.yaml; make check-chart-sync) with its upstream
tokens filled from gateway.upstream and its routes cut to .routes (S8).
(dict "ctx" $ "routes" (list "interactive" "ci")).

The fill works on the parsed tree, so no value is spliced into YAML text:
hostOverride `__UPSTREAM_HOST__:__UPSTREAM_PORT__` becomes host:port, and
backendTLS `__UPSTREAM_TLS__` becomes {} for tls: true (a backendTLS policy
with the image's roots) or null for false, never a boolean (S26). Each kept
route keeps its own prefix strip (S27). A token left anywhere fails the
render, so a canonical file that grows a new token cannot ship unfilled.
*/}}
{{- define "luma.gatewayConfig" -}}
{{- $u := .ctx.Values.gateway.upstream -}}
{{- $cfg := .ctx.Files.Get "files/agentgateway.yaml" | fromYaml -}}
{{- if hasKey $cfg "Error" -}}
{{- fail (printf "files/agentgateway.yaml does not parse: %s" $cfg.Error) -}}
{{- end -}}
{{- $kept := list -}}
{{- range $route := $cfg.routes -}}
{{- if has $route.name $.routes -}}
{{- range $backend := $route.backends -}}
{{- with $backend.ai -}}
{{- if eq (toString .hostOverride) "__UPSTREAM_HOST__:__UPSTREAM_PORT__" -}}
{{- $_ := set . "hostOverride" (printf "%s:%d" $u.host (int $u.port)) -}}
{{- end -}}
{{- with .policies -}}
{{- if eq (toString .backendTLS) "__UPSTREAM_TLS__" -}}
{{- if $u.tls -}}
{{- $_ := set . "backendTLS" (dict) -}}
{{- else -}}
{{- $_ := set . "backendTLS" nil -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $kept = append $kept $route -}}
{{- end -}}
{{- end -}}
{{- if ne (len $kept) (len .routes) -}}
{{- fail (printf "the gateway config has routes %v, not all of %v" (pluck "name" $cfg.routes) .routes) -}}
{{- end -}}
{{- $_ := set $cfg "routes" $kept -}}
{{- $out := toYaml $cfg -}}
{{- if contains "__UPSTREAM_" $out -}}
{{- fail "files/agentgateway.yaml has an __UPSTREAM_*__ token the chart does not fill" -}}
{{- end -}}
{{- $out -}}
{{- end }}

{{/* The Core-audience token of an internal caller (P20), as a pod volume. */}}
{{- define "luma.coreTokenVolume" -}}
- name: core-token
  projected:
    sources:
      - serviceAccountToken:
          audience: luma-core-internal
          expirationSeconds: 600
          path: token
{{- end }}

{{/*
An evals pod's spec (C6 "Evals", S6, S34, S35), for the CronJobs and the
gate Job: (dict "ctx" $ "suite" "nightly" "gateway" <url> "args" <extra>).
The CI bearer only; the conductor image; golden tasks at /etc/luma/evals.
The gate Job adds its gateway sidecar and volume through "sidecar" and
"extraVolumes" (YAML text, already indented for a list).
*/}}
{{- define "luma.evalsPodSpec" -}}
{{- $root := .ctx -}}
{{- $e := $root.Values.evals -}}
{{- $c := $root.Values.conductor -}}
{{- $image := include "luma.image" (dict "ctx" $root "image" $c.image) -}}
serviceAccountName: luma-evals
automountServiceAccountToken: false
enableServiceLinks: false
restartPolicy: Never
priorityClassName: {{ $root.Values.priorityClass.name }}
securityContext:
  {{- include "luma.podSecurityContext" $root | nindent 2 }}
{{- with include "luma.placement" (dict "v" $e) | trim }}
{{ . }}
{{- end }}
{{- with .sidecar }}
initContainers:
  {{- . | nindent 2 }}
{{- end }}
containers:
  - name: evals
    image: {{ $image }}
    imagePullPolicy: IfNotPresent
    command: ["/nodejs/bin/node"]
    args: {{ concat (list "/app/dist/evals/main.js" "run" "--suite" .suite) (.args | default list) | toJson }}
    env:
      - name: LUMA_GATEWAY_URL
        value: {{ .gateway }}
      # The ci route's bearer only.
      - name: LUMA_GATEWAY_TOKEN
        valueFrom:
          secretKeyRef:
            name: {{ $root.Values.internalSecretName }}
            key: GATEWAY_TOKEN_CI
      - name: LUMA_EGRESS_PROXY
        value: http://luma-egress-web:4750
      - name: LUMA_CORE_HTTP_URL
        value: http://luma-core-internal:8081
      - name: LUMA_CORE_TOKEN_FILE
        value: /var/run/secrets/luma/core/token
      - name: LUMA_CLI_PATH
        value: /opt/claude-cli/claude
      - name: LUMA_DATA_DIR
        value: /var/lib/luma
      - name: TMPDIR
        value: /var/lib/luma/tmp
      # Reported as the run's image (S6).
      - name: LUMA_IMAGE
        value: {{ $image | quote }}
      {{- if $c.extraCaCertsConfigMap }}
      - name: LUMA_EXTRA_CA_CERTS
        value: /etc/luma/extra-ca/ca.crt
      {{- end }}
    volumeMounts:
      - name: data
        mountPath: /var/lib/luma
      - name: core-token
        mountPath: /var/run/secrets/luma/core
        readOnly: true
      - name: golden-tasks
        mountPath: /etc/luma/evals
        readOnly: true
      {{- if $c.extraCaCertsConfigMap }}
      - name: extra-ca
        mountPath: /etc/luma/extra-ca
        readOnly: true
      {{- end }}
    resources:
      {{- toYaml $e.resources | nindent 6 }}
    securityContext:
      {{- include "luma.containerSecurityContext" $root | nindent 6 }}
volumes:
  # Disk-backed: a Memory emptyDir would count against the evals' request.
  - name: data
    emptyDir:
      sizeLimit: 1Gi
  {{- include "luma.coreTokenVolume" $root | nindent 2 }}
  - name: golden-tasks
    configMap:
      name: {{ $e.existingConfigMap | default "luma-evals" }}
  {{- if $c.extraCaCertsConfigMap }}
  - name: extra-ca
    configMap:
      name: {{ $c.extraCaCertsConfigMap }}
      items:
        - key: ca.crt
          path: ca.crt
  {{- end }}
  {{- with .extraVolumes }}
  {{- . | nindent 2 }}
  {{- end }}
{{- end }}

{{/* The gate Job's gateway: a native sidecar with the ci route only. */}}
{{- define "luma.gateJobGateway" -}}
{{- $g := .Values.gateway -}}
- name: gateway
  image: {{ include "luma.image" (dict "ctx" $ "image" $g.image) }}
  imagePullPolicy: IfNotPresent
  restartPolicy: Always
  args: {{ list "-c" (include "luma.gatewayConfig" (dict "ctx" $ "routes" (list "ci"))) | toJson }}
  ports:
    - name: http
      containerPort: 8080
  env:
    - name: GATEWAY_TOKEN_CI
      valueFrom:
        secretKeyRef:
          name: {{ .Values.internalSecretName }}
          key: GATEWAY_TOKEN_CI
  volumeMounts:
    - name: anthropic
      mountPath: /run/secrets/anthropic
      readOnly: true
  # The evals start once the gateway is ready.
  startupProbe:
    httpGet:
      path: /healthz/ready
      port: 15021
    periodSeconds: 1
    failureThreshold: 60
  resources:
    {{- toYaml $g.resources | nindent 4 }}
  securityContext:
    {{- include "luma.containerSecurityContext" . | nindent 4 }}
{{- end }}

{{- define "luma.gateJobGatewayVolume" -}}
- name: anthropic
  secret:
    secretName: {{ .Values.gateway.anthropicSecretName }}
    items:
      - key: ANTHROPIC_KEY_CI
        path: ci
{{- end }}
