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
