{{- define "taskflow.fullname" -}}
{{- .Release.Name -}}
{{- end -}}

{{- define "taskflow.labels" -}}
app.kubernetes.io/name: taskflow
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end -}}