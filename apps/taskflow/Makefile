# ============================================================================
# TaskFlow — K3s/Helm/GitOps (ADR-018) — the one-command cluster loop.
# ----------------------------------------------------------------------------
# WHAT : the local deploy loop for the umbrella chart (k8s/chart): a k3d
#        cluster on the Mac, helm for the fast iteration loop, ArgoCD as the
#        GitOps door. The flow, in order:
#
#   make k3d-up        k3d cluster + /etc/hosts hint        (once per machine)
#   make images        build the 3 kitchens + import into k3d
#   make helm-deploy   helm upgrade --install + wait 4/4    (the fast loop)
#   make argocd-up     install ArgoCD + repo creds          (needs ARGOCD_PAT)
#   make argocd-sync   apply the Application + wait Synced/Healthy
#   make status        one-shot: pods + Application + ingress
#   make k3d-down      tear it all down
#   make vm-deploy     the $0 VM path (ghcr + k3s on the box)
#
# WHY  : ADR-016 proved the one-command deploy on the $0 VM (compose). This is
#        the K8s sibling — the same one-command discipline, plus the new
#        capability being proven: the GitOps loop (push -> ArgoCD syncs).
# HOW  : k3d = a real K3s cluster in Docker on the Mac. Until argocd-sync
#        applies the Application, helm-deploy is the fast loop (ArgoCD is not
#        yet in charge, so no selfHeal fight). After argocd-sync, the repo is
#        the only door: change the repo, push, ArgoCD converges.
# INVAR: 1) pullPolicy Never (values.k3d.yaml) — images are BUILT LOCALLY and
#         imported into k3d; the cluster never pulls from a registry.
#        2) cellar.sql — ONE canonical file, delivered at render time
#         (--set-file / ArgoCD fileParameters); never copied into the chart.
#        3) After argocd-sync: no kubectl apply of app manifests, no hand
#         helm upgrade — the repo is the only door (selfHeal reverts edits).
# ============================================================================

CLUSTER      := taskflow
NS           := taskflow
CHART        := k8s/chart
APP          := k8s/argocd/application.yaml
CELLAR       := cellar.sql
# Default to the current commit's short SHA, NOT "latest". The vm-deploy path
# pulls from ghcr with pullPolicy IfNotPresent (values.vm.yaml): a "latest" the
# box already has cached is never re-pulled, so a bare `make vm-deploy` would
# keep running a stale image. A per-commit tag is unique (IfNotPresent pulls it)
# AND idempotent (re-deploying the same commit reuses the tag — no registry
# garbage). Override with TAG=... for a custom tag.
TAG          ?= $(shell git rev-parse --short HEAD)
INGRESS_HOST ?= taskflow.local

# The door (Auth0) — the web kitchen bakes these at BUILD time (NEXT_PUBLIC_*).
AUTH0_DOMAIN    ?= dev-qr8x8ecg3nfb603i.uk.auth0.com
AUTH0_AUDIENCE  ?= https://dev-qr8x8ecg3nfb603i.uk.auth0.com/api/v2/
# The SPA client id lives in the gitignored web/.env.local (compose reads it too).
AUTH0_CLIENT_ID ?= $(shell sed -n 's/^NEXT_PUBLIC_AUTH0_CLIENT_ID=//p' web/.env.local 2>/dev/null)

# The $0 VM (ADR-016's box) — the vm-deploy path.
SSH_KEY  ?= $(HOME)/Tech/vault/docs/aws-cloud/foundry-taskflow-app.pem
BOX_HOST ?= ubuntu@ec2-54-242-233-117.compute-1.amazonaws.com
BOX_REPO ?= ~/tech-foundry
REGISTRY ?= ghcr.io/ratneshmurugesan
# The box is x86_64; the Mac is arm64. vm-deploy builds for the BOX's arch
# (QEMU-emulated on the Mac) so the images it pulls can actually run there.
# (The local k3d `images` target stays host-arch/arm64 — it imports, never pulls.)
VM_PLATFORM ?= linux/amd64
# The ghcr username (= the registry owner). Builds the pull secret on the box;
# pair with GITHUB_TOKEN (needs read:packages — write:packages implies it).
GHCR_USER ?= ratneshmurugesan
# The k3s stack's OWN public hostname — distinct from compose's two
# (taskflow-fe / taskflow) so the two stacks run side by side, no tunnel fight.
# Must match values.vm.yaml's ingress.host. The tunnel routes it to :80 (Traefik).
VM_HOST ?= taskflow-k8s.ratnesh-foundry.space

# ArgoCD version, pinned for a reproducible install.yaml (bump deliberately).
ARGOCD_VERSION ?= v3.6.3

.PHONY: help k3d-up images helm-deploy argocd-up argocd-sync wait-healthy status k3d-down vm-deploy

help: ## show this help
	@grep -E '^[a-zA-Z_-]+:.*## ' $(MAKEFILE_LIST) | awk 'BEGIN{FS=":.*## "}{printf "  \033[36m%-14s\033[0m %s\n", $$1, $$2}'

k3d-up: ## 1 — k3d cluster (a real K3s in Docker) + /etc/hosts hint
	@command -v k3d >/dev/null 2>&1 || { echo "k3d not found — brew install k3d-io/k3d/k3d"; exit 1; }
	# k3d v5.x has NO --with-ingress-nginx helper flag (removed upstream).
	# Ingress = k3s's built-in Traefik, exposed on the host via -p 80/443.
	# The chart ships an Ingress (values.k3d.yaml: host taskflow.local) —
	# Traefik serves it; without a controller it would be a dead object.
	k3d cluster create $(CLUSTER) --wait -p 80:80@server:0 -p 443:443@server:0 || k3d cluster list
	@grep -qE '^[0-9.]+\s+$(INGRESS_HOST)\s*$$' /etc/hosts 2>/dev/null || \
	  echo "hint: add to /etc/hosts ->  echo '127.0.0.1 $(INGRESS_HOST)' | sudo tee -a /etc/hosts"
	@echo "next: make images && make helm-deploy"

images: ## 2 — build the 3 kitchens + import them into k3d (pullPolicy Never)
	@test -n "$(AUTH0_CLIENT_ID)" || { echo "web/.env.local missing NEXT_PUBLIC_AUTH0_CLIENT_ID — the SPA would bake in an empty door"; exit 1; }
	docker build -t taskflow-py:$(TAG) ./py
	docker build -t taskflow-ts:$(TAG) ./ts
	docker build -t taskflow-web:$(TAG) \
	  --build-arg NEXT_PUBLIC_AUTH0_DOMAIN=$(AUTH0_DOMAIN) \
	  --build-arg NEXT_PUBLIC_AUTH0_CLIENT_ID=$(AUTH0_CLIENT_ID) \
	  --build-arg NEXT_PUBLIC_AUTH0_AUDIENCE=$(AUTH0_AUDIENCE) \
	  --build-arg BACKEND_URL=http://taskflow-ts:8000 \
	  ./web
	k3d image import taskflow-py:$(TAG) -c $(CLUSTER)
	k3d image import taskflow-ts:$(TAG) -c $(CLUSTER)
	k3d image import taskflow-web:$(TAG) -c $(CLUSTER)

helm-deploy: ## 3 — helm upgrade --install + wait 4/4 Ready (the fast loop)
	kubectl create namespace $(NS) --dry-run=client -o yaml | kubectl apply -f -
	helm upgrade --install taskflow $(CHART) -n $(NS) \
	  -f $(CHART)/values.k3d.yaml \
	  --set-file cellarSql=$(CELLAR) \
	  --set images.py.tag=$(TAG) \
	  --set images.ts.tag=$(TAG) \
	  --set images.web.tag=$(TAG)
	$(MAKE) wait-healthy

argocd-up: ## 4 — install ArgoCD + the repo creds secret (needs ARGOCD_PAT)
	@test -n "$(ARGOCD_PAT)" || { echo "set ARGOCD_PAT=<GitHub PAT with repo read> — ArgoCD clones with it"; exit 1; }
	# ArgoCD is installed from the official install.yaml, NOT the helm chart:
	# the chart repo (argoproj.github.io/argo-cd) is gone (404) — the project's
	# own docs now mandate `kubectl apply install.yaml`. --server-side
	# --force-conflicts are required (CRD size limit). Pinned via ARGOCD_VERSION.
	kubectl create namespace argocd --dry-run=client -o yaml | kubectl apply -f -
	kubectl -n argocd apply --server-side --force-conflicts \
	  -f https://raw.githubusercontent.com/argoproj/argo-cd/$(ARGOCD_VERSION)/manifests/install.yaml
	kubectl -n argocd create secret generic taskflow-repo \
	  --from-literal=username=git \
	  --from-literal=password='$(ARGOCD_PAT)' \
	  --dry-run=client -o yaml | kubectl apply -n argocd -f -
	@echo "next: make argocd-sync"

argocd-sync: ## 5 — GitOps takes over: apply the Application + wait Synced/Healthy
	kubectl apply -f $(APP)
	@echo "waiting for ArgoCD Synced/Healthy (up to 5 min)..."
	@ok=0; \
	for i in $$(seq 1 60); do \
	  st=$$(kubectl -n argocd get application taskflow -o jsonpath='{.status.sync.status}/{.status.health.status}' 2>/dev/null || echo Unknown/Unknown); \
	  if [ "$$st" = "Synced/Healthy" ]; then ok=1; echo "ArgoCD: $$st"; break; fi; \
	  echo "  ... $$st"; sleep 5; \
	done; \
	if [ "$$ok" != 1 ]; then kubectl -n argocd get application taskflow; exit 1; fi

wait-healthy: ## wait until 4/4 pods are Ready (up to 5 min)
	@echo "waiting for 4/4 pods Ready (up to 5 min)..."
	@ok=0; \
	for i in $$(seq 1 60); do \
	  ready=$$(kubectl -n $(NS) get pods -o jsonpath='{range .items[*]}{.status.conditions[?(@.type=="Ready")].status}{" "}{end}' 2>/dev/null | tr ' ' '\n' | grep -c '^True$$' || true); \
	  if [ "$$ready" -ge 4 ]; then ok=1; echo "4/4 Ready after ~$$((i*5))s"; break; fi; \
	  sleep 5; \
	done; \
	if [ "$$ok" != 1 ]; then \
	  kubectl -n $(NS) get pods -o wide; \
	  kubectl -n $(NS) get events --sort-by=.lastTimestamp 2>/dev/null | tail -15; \
	  exit 1; \
	fi

status: ## one-shot: pods + ArgoCD Application + ingress
	kubectl -n $(NS) get pods -o wide
	kubectl -n argocd get application taskflow 2>/dev/null || echo "(Application not applied yet — make argocd-sync)"
	kubectl -n $(NS) get ingress 2>/dev/null || true

k3d-down: ## tear it all down (cluster + images; the repo is untouched)
	k3d cluster delete $(CLUSTER) || true

vm-deploy: ## the $0 VM (k3s) path: build+push to ghcr, helm upgrade on the box
	@test -n "$(GITHUB_TOKEN)" || { echo "set GITHUB_TOKEN (ghcr push)"; exit 1; }
	docker build --platform $(VM_PLATFORM) -t $(REGISTRY)/taskflow-py:$(TAG) ./py
	docker build --platform $(VM_PLATFORM) -t $(REGISTRY)/taskflow-ts:$(TAG) ./ts
	docker build --platform $(VM_PLATFORM) -t $(REGISTRY)/taskflow-web:$(TAG) \
	  --build-arg NEXT_PUBLIC_AUTH0_DOMAIN=$(AUTH0_DOMAIN) \
	  --build-arg NEXT_PUBLIC_AUTH0_CLIENT_ID=$(AUTH0_CLIENT_ID) \
	  --build-arg NEXT_PUBLIC_AUTH0_AUDIENCE=$(AUTH0_AUDIENCE) \
	  --build-arg BACKEND_URL=http://taskflow-ts:8000 \
	  ./web
	docker push $(REGISTRY)/taskflow-py:$(TAG)
	docker push $(REGISTRY)/taskflow-ts:$(TAG)
	docker push $(REGISTRY)/taskflow-web:$(TAG)
	ssh -i $(SSH_KEY) -o BatchMode=yes $(BOX_HOST) \
	  "command -v k3s >/dev/null || { echo 'k3s not on the box yet (it runs compose, ADR-016) — install k3s + helm + kubectl first'; exit 1; }; \
	   command -v helm >/dev/null || { echo 'helm not on the box — install it first (see k8s/README.md §8)'; exit 1; }; \
	   command -v kubectl >/dev/null || { echo 'kubectl not on the box — install it (or symlink k3s kubectl)'; exit 1; }"
	# The ghcr packages are private. kubectl >= 1.37 removed `create secret
	# --from-file`, so we build the dockerconfigjson Secret as YAML. We build
	# the COMPLETE manifest on the Mac (GHCR_USER + GITHUB_TOKEN) and ship that
	# static file, then `kubectl apply -f` it on the box. No remote command
	# substitution / printf: the earlier `B64=$(base64 ...)` inside the
	# double-quoted ssh arg was eaten by the LOCAL shell before it reached the
	# box (it arrived as `\64`). A static file has nothing for a shell to mangle.
	# Idempotent: re-running refreshes the token. The token is base64 (reversible)
	# but only lives in /tmp on both ends and is deleted after. `@` keeps it out
	# of the echoed command.
	@echo "creating the ghcr pull secret on the box"
	@GHCR_AUTH=$$(printf '%s:%s' '$(GHCR_USER)' '$(GITHUB_TOKEN)' | base64 | tr -d '\n') && \
	 B64=$$(printf '{"auths":{"ghcr.io":{"auth":"%s"}}}' "$$GHCR_AUTH" | base64 | tr -d '\n') && \
	 printf 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: ghcr-pull\n  namespace: $(NS)\ntype: kubernetes.io/dockerconfigjson\ndata:\n  .dockerconfigjson: %s\n' "$$B64" > /tmp/ghcr-pull-secret.yaml
	@scp -i $(SSH_KEY) -o BatchMode=yes /tmp/ghcr-pull-secret.yaml $(BOX_HOST):/tmp/ghcr-pull-secret.yaml
	@ssh -i $(SSH_KEY) -o BatchMode=yes $(BOX_HOST) \
	   "kubectl create namespace $(NS) --dry-run=client -o yaml | kubectl apply -f - && \
	    kubectl apply -n $(NS) -f /tmp/ghcr-pull-secret.yaml && \
	    rm -f /tmp/ghcr-pull-secret.yaml"
	@rm -f /tmp/ghcr-pull-secret.yaml
	ssh -i $(SSH_KEY) -o BatchMode=yes $(BOX_HOST) \
	  "cd $(BOX_REPO) && git fetch origin && git reset --hard origin/dev && \
	   helm upgrade --install taskflow apps/taskflow/k8s/chart -n $(NS) --create-namespace \
	   -f apps/taskflow/k8s/chart/values.vm.yaml \
	   --set-file cellarSql=apps/taskflow/cellar.sql \
	   --set images.py.repository=$(REGISTRY)/taskflow-py \
	   --set images.ts.repository=$(REGISTRY)/taskflow-ts \
	   --set images.web.repository=$(REGISTRY)/taskflow-web \
	   --set images.py.tag=$(TAG) --set images.ts.tag=$(TAG) --set images.web.tag=$(TAG) \
	   --set ingress.host=$(VM_HOST)"
	# A clear failure mode: wait for the workloads to be Ready on the box. An
	# ImagePullBackOff (bad/missing pull secret) surfaces HERE, not as an opaque
	# tunnel 404. `rollout status` returns non-zero on timeout -> make stops.
	@echo "waiting for the cellar + kitchens to be ready (on the box)"
	ssh -i $(SSH_KEY) -o BatchMode=yes $(BOX_HOST) \
	  "kubectl -n $(NS) rollout status statefulset/taskflow-cellar --timeout=180s && \
	   kubectl -n $(NS) rollout status deploy/taskflow-py --timeout=120s && \
	   kubectl -n $(NS) rollout status deploy/taskflow-ts --timeout=120s && \
	   kubectl -n $(NS) rollout status deploy/taskflow-web --timeout=120s && \
	   kubectl get pods -n $(NS)"
	# The street is the test: curl from THIS machine. /workspaces (not /): the
	# web root 404s for non-JS clients (the documented quirk), /workspaces is 200.
	@echo "street proof: https://$(VM_HOST)/workspaces"
	@ok=0; \
	for i in $$(seq 1 24); do \
	  code=$$(curl -s -o /dev/null -w '%{http_code}' https://$(VM_HOST)/workspaces 2>/dev/null || echo 000); \
	  if [ "$$code" = "200" ] || [ "$$code" = "204" ]; then ok=1; echo "tunnel OK ($$code) after ~$$((i*5))s"; break; fi; \
	  echo "  ... $$code"; sleep 5; \
	done; \
	if [ "$$ok" != 1 ]; then echo "street check FAILED (last: $$code) — is the tunnel route for $(VM_HOST) -> :80 configured?"; exit 1; fi
