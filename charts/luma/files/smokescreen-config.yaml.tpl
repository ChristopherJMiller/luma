{{- /*
smokescreen `web`'s config (C8, Task 26b), rendered by templates/egress-web.yaml
with tpl. smokescreen v0.1.0 loads it with yaml.UnmarshalStrict: an unknown
key stops the proxy, so this file names only keys it knows. Lists are JSON
(valid YAML), so no value is spliced into YAML text.
*/ -}}
{{- $w := .Values.egress.web -}}
# smokescreen already denies the private and special ranges; listing them
# states intent and survives a default that changes.
deny_ranges: {{ concat $w.denyRanges $w.extraDenyRanges | toJson }}
allow_ranges: {{ $w.allowRanges | default list | toJson }}
deny_addresses: {{ $w.denyAddresses | default list | toJson }}
# The CLI sends no client certificate, so every request takes the ACL's
# default rule.
allow_missing_role: true
acl_file: /etc/smokescreen/acl.yaml
idle_timeout: 600s
exit_timeout: 20s
