# TaskFlow — k8s: the cluster loop (K3s + Helm + GitOps)

> **Day 23** (2026-11-25/26) built this directory. One umbrella chart, one ArgoCD
> Application, one Makefile loop — the K8s sibling of ADR-016's one-command
> compose deploy, plus the new capability being proven: **the GitOps loop**
> (push → ArgoCD syncs, no hand `kubectl apply` of app manifests).
>
> The day's record: `docs_v2/notes/day-23-k3s-helm-gitops-2026-11-25-1547.md`.
> This README is the *derived* map of what that day shipped — if the files and
> this page disagree, the files win (ADR-013), then fix this page.

---

## 1. What this directory is (30-second version)

```
apps/taskflow/
├── Makefile                    ← the one-command loop (lives one level up)
├── cellar.sql                  ← ONE canonical schema+RLS file (Day 22, ADR-017)
└── k8s/
    ├── chart/                  ← the umbrella chart: the whole restaurant
    │   ├── Chart.yaml
    │   ├── values.yaml         ← defaults (the neutral kitchen)
    │   ├── values.k3d.yaml     ← local overrides: pullPolicy Never
    │   ├── values.vm.yaml      ← $0 VM overrides: pull from ghcr
    │   └── templates/
    │       ├── _helpers.tpl    ← the shared label set
    │       ├── secrets.yaml    ← every secret the app needs, one Secret
    │       ├── cellar.yaml     ← ConfigMap + Service + StatefulSet + init Job
    │       ├── kitchens.yaml   ← py + ts: Deployment + Service each
    │       └── web.yaml        ← web Deployment + Service + Ingress
    └── argocd/
        └── application.yaml    ← the GitOps contract
```

**The restaurant** (the house glossary, rule 16): cellar = Postgres · kitchens =
the two language tracks (py/ts) · dining room = the web · door = Auth0 ·
cashier = Razorpay. The chart deploys the whole restaurant as one release;
ArgoCD is the bouncer who makes sure the cluster always matches the repo.

---

## 2. Architecture — high level

```mermaid
flowchart LR
    subgraph OUT["Outside the cluster"]
        B["Browser"]
        A0["Auth0 - the door"]
        RP["Razorpay - the cashier"]
        GH["GitHub - dev branch"]
    end
    subgraph MAC["The Mac"]
        COL["colima - the Docker daemon"]
        MK["make - the loop"]
    end
    subgraph CL["k3d cluster - one K3s node plus loadbalancer"]
        TR["Traefik - K3s built-in ingress"]
        WEB["web :3000 - the dining room"]
        TS["ts kitchen :8000"]
        PY["py kitchen :8001"]
        PG["cellar :5432 - Postgres 15 on a PVC"]
        ARGO["ArgoCD - ns argocd"]
    end
    B -->|"taskflow.local:80"| TR
    TR --> WEB
    WEB -->|"proxy /api to"| TS
    TS --> PG
    PY --> PG
    TS -.->|"JWKS badge verify"| A0
    PY -.->|"JWKS badge verify"| A0
    TS -.->|"checkout plus webhooks"| RP
    PY -.->|"checkout plus webhooks"| RP
    MK -->|"helm and kubectl"| TR
    MK -->|"helm and kubectl"| ARGO
    GH -.->|"poll plus PAT clone"| ARGO
    ARGO -.->|"sync plus selfHeal"| TR
    COL -->|"hosts the cluster"| CL
```

Three planes, one cluster:

| Plane | Who | Job |
|---|---|---|
| **Build plane** (the Mac) | `make` + colima/Docker | builds the 3 images, imports them into k3d, or pushes to ghcr for the VM |
| **Deploy plane** | helm CLI *or* ArgoCD | renders the chart, applies manifests, waits for health |
| **Runtime plane** (in-cluster) | Traefik → web → ts/py → cellar | serves the app; Auth0 + Razorpay are called *out* of the cluster |

The two deploy-plane actors are **phases of the same loop**, not alternatives:
helm is the fast loop *until* ArgoCD takes over; after `make argocd-sync`,
the repo is the only door (invariant 3 in the Makefile header).

---

## 3. Start to finish — the deploy sequence

This is the whole day, in order: `k3d-up → images → helm-deploy → argocd-up → argocd-sync`,
then the day-to-day loop that makes the exercise worthwhile.

```mermaid
sequenceDiagram
    autonumber
    participant Dev as Developer
    participant Make as make - the Makefile
    participant Docker as Docker daemon - colima
    participant K3d as k3d - K3s in Docker
    participant Helm as helm CLI
    participant K8s as K3s API server
    participant Argo as ArgoCD - ns argocd
    participant Repo as GitHub - dev branch

    Note over Dev,Repo: Phase 1 - make k3d-up, once per machine
    Dev->>Make: make k3d-up
    Make->>K3d: k3d cluster create taskflow, port-map 80 and 443
    K3d->>Docker: start the server node and the loadbalancer node
    Docker-->>K3d: nodes up, Traefik is built into K3s
    K3d-->>Make: cluster ready
    Make-->>Dev: hint - add 127.0.0.1 taskflow.local to /etc/hosts

    Note over Dev,Repo: Phase 2 - make images
    Dev->>Make: make images
    Make->>Docker: docker build taskflow-py from py/
    Make->>Docker: docker build taskflow-ts from ts/
    Make->>Docker: docker build taskflow-web, bakes NEXT_PUBLIC_* at build time
    Make->>K3d: k3d image import, three times
    K3d-->>Make: images live in the cluster image store

    Note over Dev,Repo: Phase 3 - make helm-deploy, the fast loop
    Dev->>Make: make helm-deploy
    Make->>K8s: kubectl create namespace taskflow
    Make->>Helm: helm upgrade --install taskflow, values.k3d.yaml, set-file cellarSql
    Helm->>K8s: apply Secret, ConfigMap cellar-sql, 3 Services, StatefulSet, 3 Deployments, Ingress
    K8s->>K8s: schedule the cellar pod, bind the PVC, initdb on first boot
    K8s-->>Helm: cellar Ready via the pg_isready probe
    Helm->>K8s: fire the init Job - db-push then cellar.sql
    K8s-->>Helm: Job succeeded, deleted after 60s
    Make->>K8s: poll the pods every 5s, up to 5 min
    K8s-->>Make: 4 of 4 Ready

    Note over Dev,Repo: Phase 4 - make argocd-up, then make argocd-sync
    Dev->>Make: make argocd-up, with ARGOCD_PAT set
    Make->>K8s: install the argocd chart in ns argocd
    Make->>K8s: create the taskflow-repo secret holding the PAT
    Dev->>Make: make argocd-sync
    Make->>K8s: kubectl apply the Application manifest
    Argo->>Repo: clone the dev branch with the PAT
    Argo->>Argo: render the chart with values.k3d.yaml plus fileParameters cellarSql
    Argo->>K8s: sync all manifests, CreateNamespace
    K8s-->>Argo: Healthy
    Argo-->>Make: Synced/Healthy, GitOps is now in charge

    Note over Dev,Repo: Day to day - the GitOps loop
    Dev->>Repo: git push to dev
    Repo-->>Argo: the poller sees the new commit
    Argo->>K8s: automated sync
    K8s-->>Argo: Healthy
    Note over Argo,K8s: selfHeal reverts any manual kubectl edit back to the repo
```

**Why this order is load-bearing:**

1. **k3d before images** — `k3d image import` needs a live cluster to import into.
2. **images before helm-deploy** — with `pullPolicy: Never` (invariant 1), a pod
   referencing a tag that isn't in the cluster image store goes `ErrImageNeverPull`
   instantly. Build first, deploy second.
3. **helm-deploy before argocd** — until the Application is applied, ArgoCD is not
   in charge, so helm can iterate without a selfHeal fight (Makefile header, HOW).
   Once `argocd-sync` lands, the roles invert: the repo is the only door.
4. **The /etc/hosts hint is a hint, not a step** — it needs `sudo`; the Makefile
   prints it and moves on. The Ingress is dead without it (Traefik matches on
   `Host: taskflow.local`).

---

## 4. Boot sequence — what happens inside the cluster

The low-level story of one `helm upgrade --install`. The interesting part is the
**start-order race**: the init Job (schema + RLS) and the kitchen Deployments are
scheduled in parallel by the API server; the kitchens' `wait-for-cellar`
initContainer is what breaks the race.

```mermaid
sequenceDiagram
    autonumber
    participant K8s as K3s control plane
    participant EP as endpoints controller
    participant C as cellar pod - postgres 15
    participant J as init Job - two phases
    participant K as kitchen pods - py and ts
    participant W as web pod - Next.js

    K8s->>C: schedule the StatefulSet pod, stable identity cellar-0
    C->>C: first boot - initdb on the fresh PVC
    C->>C: pg_isready probe passes, pod flips Ready
    K8s->>EP: pod matches the Service selector - both label sets
    EP-->>K8s: endpoint registered, taskflow-cellar:5432 resolves in-cluster
    Note over K8s,J: the helm post-install hook fires after the release is applied
    K8s->>J: create the Job
    J->>C: phase 1 - pnpm db:push as postgres, drizzle owns the DDL
    J->>C: phase 2 - psql cellar.sql as postgres, arms RLS, stops on first error
    J-->>K8s: Job complete, ttlSecondsAfterFinished 60 deletes it
    K8s->>K: schedule the kitchen pods - racing the Job
    K->>C: initContainer loop - SELECT 1 FROM workspaces as taskflow_app
    C-->>K: the role and the tables exist, the cellar answers over TCP
    K->>K: main container boots - uvicorn on 8001, fastify on 8000
    K8s->>W: schedule the web pod
    W->>K: initContainer loop - wget taskflow-ts:8000/health
    K-->>W: 200
    W->>W: main container boots - next on 3000
    Note over K8s: Traefik picks up the Ingress, taskflow.local serves the app
```

**What each gate proves** (the three layers of "the cellar is ready"):

| Gate | Proves | Comes from |
|---|---|---|
| cellar `pg_isready` readiness | postgres answers TCP on 5432 | `cellar.yaml` readinessProbe |
| init Job `db-push` + `cellar.sql` | schema exists (drizzle DDL) **and** RLS is armed — `ON_ERROR_STOP` semantics: a half-armed cellar fails the Job | `cellar.yaml` Job, two phases |
| kitchen `wait-for-cellar` loop | the `taskflow_app` role exists, `workspaces` exists, cellar answers over TCP *as the app role* | `kitchens.yaml` shared initContainer |

Note the division of labor the `kitchens.yaml` comment states: the Job's
`ON_ERROR_STOP` is what guarantees *RLS-armed*; the kitchen loop only breaks the
**start-order race** (it can't tell armed from un-armed — it just needs the tables
to exist before the app opens its connection pool). The web adds a fourth gate:
it's a pure proxy to the TS kitchen, so it waits for *that* kitchen's `/health`
(the K8s replacement for compose's `depends_on: taskflow-ts (healthy)`).

---

## 5. Runtime — a request's journey

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant T as Traefik - built into K3s
    participant W as web pod - Next.js 3000
    participant TS as ts kitchen - 8000
    participant PY as py kitchen - 8001
    participant C as cellar - postgres 5432
    participant A0 as Auth0 - the door
    participant RP as Razorpay - the cashier

    B->>T: GET taskflow.local
    T->>W: route by host, path /
    W-->>B: the SPA shell, 200
    B->>A0: sign in, receive the badge - a JWT
    A0-->>B: id token
    B->>TS: GET /api/workspaces with Bearer jwt
    TS->>A0: fetch the JWKS by kid, verify the signature
    A0-->>TS: signature valid, claims extracted
    TS->>C: query as taskflow_app, RLS filters the rows
    C-->>TS: only the rows the role can see
    TS-->>B: JSON
    Note over B,RP: the checkout flow
    B->>TS: POST /api/checkout
    TS->>RP: create the order, signed with RAZORPAY_SECRET
    RP-->>TS: the order id
    TS-->>B: redirect to the checkout page
    RP->>TS: the webhook, signed with RAZORPAY_WEBHOOK_SECRET
    TS->>C: record the payment
    Note over PY: the py kitchen mirrors the same paths on 8001 - parity
```

Two security boundaries, both *outside* the cluster:

- **The door (Auth0, ADR-011)** — the kitchens verify badges by fetching Auth0's
  JWKS (`kid`-keyed, cached, one re-fetch on rotation). No shared secret with
  Auth0; the badge is the only credential the API accepts.
- **The cellar (RLS, ADR-017)** — the kitchens connect as `taskflow_app`, the
  *non-owner* role. Even a compromised kitchen can only see rows its role's
  policies allow; the owner role (`postgres`) exists only inside the init Job.

The py kitchen is not on the default request path (the web proxies to ts) but
runs the same surface on 8001 — it is the parity twin the golden matrix tests
against, and it is what `vm-deploy` and the future A/B routing will use.

---

## 6. File map

| File | Kind | What | Why it exists |
|---|---|---|---|
| `chart/Chart.yaml` | chart meta | name, version, appVersion | helm's identity block; `helm.sh/chart` label source |
| `chart/values.yaml` | defaults | every knob, neutral defaults | the single place a new target overrides from |
| `chart/values.k3d.yaml` | overrides | `pullPolicy: Never`, `storageClass: ""`, host | the Mac builds + imports; no registry, no provisioner |
| `chart/values.vm.yaml` | overrides | `pullPolicy: IfNotPresent` | the $0 VM can't build; it pulls from ghcr |
| `chart/templates/_helpers.tpl` | template | the shared label set | one label definition, used by every manifest |
| `chart/templates/secrets.yaml` | template | one `Opaque` Secret, all app secrets | kitchens + cellar + Job all read from one name |
| `chart/templates/cellar.yaml` | template | ConfigMap + Service + StatefulSet + init Job | Postgres with stable storage/identity; compose boot order as a Job |
| `chart/templates/kitchens.yaml` | template | py + ts Deployment/Service pairs | the two language tracks, each gated on the cellar |
| `chart/templates/web.yaml` | template | web Deployment + Service + Ingress | the dining room and the only door to the outside |
| `argocd/application.yaml` | GitOps contract | Application → chart on `dev` | the repo is the only door; auto-sync + selfHeal |
| `apps/taskflow/Makefile` | loop | 9 targets | one-command discipline (ADR-016's sibling) |
| `apps/taskflow/cellar.sql` | schema | DDL + RLS, ONE canonical file | rendered in at deploy time; never copied into the chart |

---

## 7. File-by-file deep dive

### 7.1 `chart/Chart.yaml` — the chart's identity

**What:** helm's required metadata block. **Why:** nothing here is configurable —
it exists so `helm` knows what it is rendering and so the `helm.sh/chart` label
carries the version.

| Line | Content | Why |
|---|---|---|
| 1 | `apiVersion: v2` | the current chart API |
| 2 | `name: taskflow` | becomes the `helm.sh/chart` label prefix and the default release name |
| 3 | `description: "…the whole restaurant…"` | shows in `helm search`/`helm show chart`; the glossary in one line |
| 4 | `type: application` | a chart that renders resources (vs `library`/`dependency`) |
| 5 | `version: 0.1.0` | the *chart* version — bumped when templates change |
| 6 | `appVersion: "0.1.0` | the *app* version — informational here; images carry their own tags |

**How it's used:** `_helpers.tpl` interpolates `{{ .Chart.Name }}-{{ .Chart.Version }}`
into the `helm.sh/chart` label, so every object in the release is traceable to
the chart that rendered it.

---

### 7.2 `chart/values.yaml` — the neutral kitchen (54 lines)

**What:** every knob the chart exposes, with defaults that are *deliberately
incomplete for any real target* — both real targets override. **Why:** one values
tree means a new target = one small override file, never a forked chart.

| Lines | Knob | What | Why |
|---|---|---|---|
| 5–17 | `images.{py,ts,web}` | `repository` (bare local name), `tag: latest`, `port` | the three deployables; ports match the Dockerfiles (8001/8000/3000) |
| 19–22 | `replicas.{py,ts,web}` | all `1` | dev targets; scale is a values change, not a template change |
| 25–33 | `cellar` | `postgres:15`, user `taskflow_app`, db `taskflow`, 1Gi | `tag "15"` matches `docker-compose.yml` exactly (ADR-006 parity); `user` is the **non-owner** role RLS binds (ADR-017) — the owner is hardcoded `postgres` in the template |
| 36–38 | `auth0.{domain,audience}` | the dev tenant | ADR-011; both kitchens read these at runtime |
| 42–45 | `razorpay.{keyId,secret,webhookSecret}` | all `""` | **empty = money routes fail closed to 503** — the chart ships safe-by-default; a target with real keys overrides |
| 48–49 | `web.backendUrl` | `http://taskflow-ts:8000` | the in-cluster Service name, not localhost; baked at build time, not runtime |
| 52–53 | `ingress.host` | `taskflow.local` | the host Traefik matches on |

**The one value with no template home:** `cellarSql` — it is a *render-time*
input (`--set-file` / ArgoCD `fileParameters`), not a stored value. See 7.7.

---

### 7.3 `chart/values.k3d.yaml` — the local target (21 lines)

**What:** the deliberate deviations for the Mac. **Why:** k3d runs on the Mac's
Docker; images are built locally and *imported*, so the cluster must never try
to pull them.

| Lines | Override | Why (the footgun it prevents) |
|---|---|---|
| 5–6 | `ingress.host: taskflow.local` | k3d port-maps 80/443 to the host; the host header is the only routing key |
| 10–16 | `pullPolicy: Never` on all 3 images | **Day-23 fix #1.** Without it, `:latest` defaults to `pullPolicy: Always` → the cluster tries to pull `taskflow-py:latest` from a registry that doesn't exist → `ImagePullBackOff` on a "Running" release. `Never` = use the imported image or fail loudly. |
| 18–21 | `storageClass: ""` | `""` renders the key with an empty value = "use the default" — K3s ships `local-path` as the default StorageClass, so the PVC binds. (An explicit *non-default* class name would leave the PVC Pending forever. Note `local-path`'s `reclaimPolicy: Delete` — §8 footgun 7 + §9.) |

Everything *not* listed falls through to `values.yaml` — that fall-through is the
whole design: the override file is a diff, not a copy.

---

### 7.4 `chart/values.vm.yaml` — the $0 VM target (19 lines)

**What:** the twin of 7.3 for the box. **Why:** the VM **can't build** images
(no dev toolchain on a $0 box), so it *pulls* from ghcr — the exact opposite of
k3d's `Never`.

| Lines | Override | Why |
|---|---|---|
| 3–8 | `pullPolicy: IfNotPresent` on all 3 images | pull the ghcr tag on first boot, reuse the cached one after; a new tag (new push) still triggers a re-pull. The Makefile's `vm-deploy` sets the full `ghcr.io/…` repositories via `--set`, so this file only fixes the *policy*. |
| 12–13 | `imagePullSecrets: [ghcr-pull]` | the ghcr packages are **private** — the box pulls with a `dockerconfigjson` secret the Makefile creates from `GHCR_USER` + `GITHUB_TOKEN`. k3d leaves this empty (it imports images locally, `pullPolicy: Never`). |
| 18–19 | `ingress.host: taskflow-k8s.ratnesh-foundry.space` | the k3s stack's **own** hostname — distinct from compose's two (`taskflow-fe` / `taskflow`) so the two stacks run side by side without a tunnel fight. |

**k3d vs vm, side by side** — same chart, opposite pull strategies:

| | k3d (Mac) | $0 VM |
|---|---|---|
| images | built locally, `k3d image import` | pushed to ghcr, pulled by the box |
| pullPolicy | `Never` | `IfNotPresent` |
| registry | none | `ghcr.io/ratneshmurugesan` |
| storage | `storageClass: ""` (local) | default (or `standard` if a provisioner exists) |
| entry point | `make helm-deploy` | `make vm-deploy` (build+push on the Mac, ssh helm on the box) |

---

### 7.5 `chart/templates/_helpers.tpl` — the shared label set (9 lines)

**What:** two named template fragments. **Why:** labels are the thing Services
select on and ArgoCD/helm use to track ownership — one definition, zero drift.

| Lines | Fragment | Why |
|---|---|---|
| 1–3 | `taskflow.fullname` → `.Release.Name` | the release name verbatim (`taskflow`); defined for the standard convention, currently unused by the templates (the labels use the 4 standard keys) |
| 5–9 | `taskflow.labels` → the 4 `app.kubernetes.io/*` + `helm.sh/chart` labels | the **standard label set** every manifest carries in its `metadata.labels` — this is what the *Day-23 fix #2* (below) depends on |

**How it's used:** `{{- include "taskflow.labels" . | nindent 4 }}` — `include`
renders the fragment, `nindent` re-indents it to the YAML level. The `{{-`/`-}}`
whitespace trimming is what keeps the rendered YAML at the right column.

---

### 7.6 `chart/templates/secrets.yaml` — one Secret, every secret (33 lines)

**What:** a single `Opaque` Secret named `taskflow`. **Why:** five consumers
(two kitchens, the cellar, the init Job, and the web's build args) all read from
one name — one place to rotate, one place to audit.

| Lines | Key(s) | What | Why |
|---|---|---|---|
| 1–8 | — | `kind: Secret`, `name: taskflow`, `type: Opaque`, `stringData` | `stringData` (not base64 `data`): helm stores it plaintext in the template, the API server base64-encodes at rest. Human-auditable. |
| 9–14 | `DATABASE_URL_PY` / `DATABASE_URL_TS` | two driver schemes for the *same* cellar | **ADR-005:** py = SQLAlchemy/asyncpg → `postgresql+asyncpg://`; ts = node-postgres → `postgres://`. One cellar, two dialects — the only reason there are two keys. Both address `taskflow-cellar:5432`, the in-cluster Service name (localhost inside a pod = the pod itself). Both use `taskflow_app` — the RLS-bound role. |
| 16–22 | `CELLAR_ADMIN_USER` / `CELLAR_ADMIN_PASSWORD` / `CELLAR_DB` / `CELLAR_OWNER_URL` | the owner role's credentials + the full owner URL | the init Job connects as `postgres` (owner) to run DDL + RLS. **Day-23 fix #3:** the *full* `CELLAR_OWNER_URL` lives here because a `$(VAR)` expansion in a container `value` only sees vars defined *earlier* in the env list — the Job's URL used to rely on it and silently rendered `postgres://postgres:@…` (no expansion). The full URL in the Secret kills the footgun. |
| 24–26 | `AUTH0_DOMAIN` / `AUTH0_AUDIENCE` | the door | ADR-011; both kitchens verify badges with these at runtime |
| 28–32 | `RAZORPAY_KEY_ID` / `RAZORPAY_SECRET` / `RAZORPAY_WEBHOOK_SECRET` | the cashier | **Day-23 fix #4:** the code reads `RAZORPAY_SECRET` — *not* `RAZORPAY_KEY_SECRET` (the 2026-10-29 gotcha: wrong name = checkout 503 "Razorpay is not configured"). Empty values = money routes fail closed to 503. |

---

### 7.7 `chart/templates/cellar.yaml` — the cellar (141 lines)

Four objects, one boot order. **What:** ConfigMap (conditional) + Service +
StatefulSet + init Job. **Why:** Postgres needs *stable* storage and identity
(StatefulSet + PVC), and the compose boot order — `db-push` then `cellar.sql` —
has to be reproduced as a Job because K8s has no `depends_on`.

| Lines | Object / block | What | Why |
|---|---|---|---|
| 1–6 | header comment | the ConfigMap contract | documents the ONE-canonical-file rule (invariant 2) |
| 6–16 | **ConfigMap `cellar-sql`** — `{{- if .Values.cellarSql }}` … `{{- end }}` | renders `cellar.sql` into a mounted file | **Conditional on purpose:** a bare `helm template` (no `--set-file`) renders *zero* ConfigMaps — the chart is inert without the file, so you can never ship a cellar with a stale/empty schema. The file is delivered at render time by helm (`--set-file cellarSql=cellar.sql`) or ArgoCD (`fileParameters`); it is **never copied into the chart** (invariant 2 — one canonical file, `apps/taskflow/cellar.sql`). |
| 21–35 | **Service `taskflow-cellar`** | selector: `app.kubernetes.io/name: taskflow` **and** `app: taskflow-cellar`; port `pg` 5432 | the in-cluster DNS name every consumer uses. The **two-label selector** is Day-23 fix #2 in selector form — it matches the pod template's two label sets (next row). |
| 37–89 | **StatefulSet `taskflow-cellar`** | `serviceName`, `replicas: 1`, pod template, PVC | `serviceName` is required and must equal the Service name (headless DNS `taskflow-cellar.taskflow-cellar`). The pod template carries **both** label sets — the standard set *and* `app: taskflow-cellar` (lines ~50–53, with the comment). **Day-23 fix #2:** the template originally carried only `app: taskflow-cellar`; the Service selector demanded the pair → **zero endpoints** → "Connection refused" on a pod that was Running *and* Ready. The most insidious failure mode in K8s: everything green, nothing reachable. |
| 59–82 | container `postgres` | `POSTGRES_USER=postgres` (owner), password/db from the Secret, `pg_isready` readiness probe, data volume at `/var/lib/postgresql/data` | the owner role is the *image's* init convention (it creates the db on first boot); `taskflow_app` is **not** created here — `cellar.sql` creates it (fixing the role in two places would drift). Readiness on `pg_isready` is what the kitchens' wait-loop and the Job effectively gate on. |
| 83–92 | `volumeClaimTemplates: data` | 1Gi `ReadWriteOnce`, optional `storageClassName` | the cellar's *stable storage* — the one reason this is a StatefulSet and not a Deployment. `{{- with .Values.cellar.storage.storageClass }}` renders the key only when set (k3d sets `""` = default; the VM leaves it unset). |
| 94–141 | **Job `taskflow-cellar-init`** | `helm.sh/hook: post-install,post-upgrade`; `hook-delete-policy: before-hook-creation,hook-succeeded`; `backoffLimit: 3`; `ttlSecondsAfterFinished: 60` | the compose boot order as a Job: **initContainer `db-push`** (the ts image has drizzle-kit — compose reuses `./ts` for this; connects via `CELLAR_OWNER_URL`) **then container `cellar-setup`** (the postgres image; `psql -f /cellar.sql` with the ConfigMap mounted at `/cellar.sql`). The hook makes it run *after* the release is applied; the delete policy means a re-deploy re-runs it (idempotent: drizzle push is a no-op on an up-to-date schema, `cellar.sql` is `IF NOT EXISTS`-shaped) and cleans up after itself. |

**The cellar's full readiness chain:** PVC bound → initdb (first boot) →
`pg_isready` Ready → endpoint registered → Job `db-push` → Job `cellar.sql`
(RLS armed) → *then* the kitchens' wait-loops see `workspaces`.

---

### 7.8 `chart/templates/kitchens.yaml` — the two kitchens (166 lines)

**What:** py + ts, each a Deployment + Service, sharing one initContainer
fragment. **Why:** the parity wall (ADR-001) means the two kitchens are the same
app in two languages — the chart must treat them symmetrically or the asymmetry
*is* the bug.

| Lines | Block | What | Why |
|---|---|---|---|
| 5–20 | `{{- define "taskflow.waitForCellar" }}` | an initContainer that loops `until psql -U taskflow_app -h taskflow-cellar -d taskflow -c 'SELECT 1 FROM workspaces'` every 2s | the K8s replacement for compose's `depends_on`. Proves three things at once: the **role** exists (auth), the **table** exists (schema), the cellar **answers over TCP** (network). The file comment is precise about what it does *not* prove: RLS-armed — that's the Job's `ON_ERROR_STOP`. |
| 22–80 | **py Deployment** | `taskflow-py`, initContainer + container `py` on 8001, env from the Secret (6 keys), liveness + readiness on `/health` via a python one-liner | the python one-liner (`urllib.request.urlopen`) is used because the py image has no `wget`/`curl` — stdlib only. `/health` is the ADR-006 lighthouse: public, no DB dependency. |
| 81–93 | **py Service** | selector `app: taskflow-py`, port 8001 | the in-cluster name the web/golden matrix use to reach the py kitchen |
| 95–152 | **ts Deployment** | mirror of the py block, container `ts` on 8000, probes via `wget --spider` | the ts image (node) *has* `wget`, so the probe is simpler. Same 6 env keys — the parity wall at the manifest level. |
| 153–166 | **ts Service** | selector `app: taskflow-ts`, port 8000 | the web's `BACKEND_URL` points here |

**The env contract (both kitchens, 6 keys):** `DATABASE_URL_{PY,TS}` (their own
driver scheme), `AUTH0_DOMAIN`, `AUTH0_AUDIENCE`, `RAZORPAY_KEY_ID`,
`RAZORPAY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` — all from the one Secret. No
`value: $(OTHER_VAR)` expansions anywhere in the chart (the footgun of 7.6,
retired).

---

### 7.9 `chart/templates/web.yaml` — the dining room + the door out (93 lines)

**What:** web Deployment + Service + Ingress. **Why:** the web is a pure proxy
to the TS kitchen plus the one edge the cluster exposes.

| Lines | Block | What | Why |
|---|---|---|---|
| 1–5 | header comment | "no runtime env" warning | `BACKEND_URL` and `NEXT_PUBLIC_*` are **baked at `docker build`** (the Makefile passes them as `--build-arg`; see `web/Dockerfile`'s ARG block). Changing them = rebuild, not redeploy — a deliberate trade (the SPA is a static asset after build). |
| 6–57 | **web Deployment** | initContainer `wait-for-ts` (loops `wget taskflow-ts:8000/health`), container on 3000, probes on **`/workspaces`** | The initContainer mirrors compose's `depends_on: taskflow-ts (healthy)`. **The probe target is the subtle line:** probes hit `/workspaces`, *not* `/` — the root page is a client-side redirect that Next serializes as HTTP 404 + `NEXT_REDIRECT` in the prerender; `wget` would read the 404 as failure and the pod would **never** go Ready. `/workspaces` is prerendered and answers 200 (the same idiom compose uses). |
| 59–71 | **web Service** | selector `app: taskflow-web`, port 3000 | the Ingress backend |
| 73–93 | **Ingress `taskflow-web`** | `ingressClassName: traefik`, host from values, `path /` Prefix → web:3000 | **K3s ships Traefik** — no controller install on either target (k3d or the VM's k3s), which is why the chart hardcodes `traefik` rather than adding a controller dependency. `Prefix` on `/` means the web owns the whole host; the web itself proxies `/api` to the ts kitchen, so no second Ingress rule is needed. |

---

### 7.10 `k8s/argocd/application.yaml` — the GitOps contract (39 lines)

**What:** the ArgoCD `Application`. **Why:** this is the object that turns the
repo into *the only door* — after it's applied, sync is automatic and selfHeal
reverts hand edits.

| Lines | Field | What | Why |
|---|---|---|---|
| 1–12 | `metadata` | name `taskflow`, ns `argocd` | the Application lives in ArgoCD's own namespace; the *app* goes to `taskflow` (destination below) |
| 13 | `project: default` | the default ArgoCD project | no custom project yet; one to add when multi-app |
| 17 | `repoURL` (https) | `https://github.com/…/tech-foundry.git` | **https, not the ssh remote** — ArgoCD clones with a PAT stored in a k8s Secret (the Makefile's `argocd-up` creates `taskflow-repo`); ssh would need key-pair plumbing for zero benefit on a private-by-PAT repo |
| 18 | `targetRevision: dev` | the branch | the working branch is the source of truth |
| 19 | `path: apps/taskflow/k8s/chart` | the chart dir | ArgoCD renders *this* path as a helm chart |
| 25–26 | `valueFiles: [values.k3d.yaml]` | **Day-23 fix #1, ArgoCD side** | relative to the chart dir. **Without this** ArgoCD renders `values.yaml` defaults → `:latest` + default `pullPolicy: Always` → `ImagePullBackOff` on a *Synced* Application. The helm CLI loop and the ArgoCD loop must render the *same* values or they fight over the release. |
| 29–31 | `fileParameters: cellarSql ← ../../cellar.sql` | the GitOps equivalent of `--set-file` | path is relative to the chart dir; `../../` climbs from `k8s/chart/` to `apps/taskflow/`. Keeps invariant 2 (one canonical file, in the repo, rendered at deploy time) true *for ArgoCD too*. |
| 33–34 | `destination` | `https://kubernetes.default.svc` (in-cluster), ns `taskflow` | the in-cluster API; the app's namespace |
| 38 | `automated: {}` | **the whole point** | auto-sync on new commits. `selfHeal` defaults true — a manual `kubectl edit` is a wound the cluster heals back to the repo. |
| 39–40 | `syncOptions: CreateNamespace=true` | ArgoCD creates ns `taskflow` itself | the Application is self-sufficient; no pre-step |

**The two render paths must agree** — this is the invariant that bit the day:

| Input | helm CLI (`make helm-deploy`) | ArgoCD |
|---|---|---|
| values | `-f values.k3d.yaml` | `valueFiles: [values.k3d.yaml]` |
| cellar.sql | `--set-file cellarSql=cellar.sql` | `fileParameters` → `../../cellar.sql` |
| image tags | `--set images.*.tag=$(TAG)` | the chart default `latest` (the VM path `--set`s ghcr repos) |

---

### 7.11 `apps/taskflow/Makefile` — the one-command loop (168 lines)

**What:** 9 targets. **Why:** ADR-016 proved one-command deploy on the $0 VM
(compose); this is the K8s sibling — same discipline, plus the GitOps loop.

**Variables (L32–52):**

| Lines | Variable | Value | Why |
|---|---|---|---|
| 32–38 | `CLUSTER`/`NS`/`CHART`/`APP`/`CELLAR`/`TAG`/`INGRESS_HOST` | `taskflow` / `taskflow` / `k8s/chart` / `k8s/argocd/application.yaml` / `cellar.sql` / `latest` / `taskflow.local` | one place to rename the world; `TAG ?=` so `make images TAG=v2` works |
| 41–44 | `AUTH0_DOMAIN`/`AUDIENCE`/`CLIENT_ID` | the dev tenant; client id **scooped from `web/.env.local`** via `$(shell sed …)` | the SPA bakes `NEXT_PUBLIC_*` at build time; the client id lives in the gitignored `.env.local` (compose reads it too) — the Makefile reads the *same* file so both paths bake the same door. The `images` target hard-fails if it's missing ("the SPA would bake in an empty door"). |
| 46–57 | `SSH_KEY`/`BOX_HOST`/`BOX_REPO`/`REGISTRY`/`GHCR_USER`/`VM_HOST` | the $0 VM's coordinates | `vm-deploy`'s inputs; `GHCR_USER` + `GITHUB_TOKEN` build the `ghcr-pull` secret; `VM_HOST` is the k3s stack's **own** tunnel hostname (distinct from compose's two) — survives the box's IP churn |

**Targets:**

| Lines | Target | What it does | Why / gotchas |
|---|---|---|---|
| 56–58 | `help` | greps the `## ` annotations | self-documenting; the `##` comments *are* the docs |
| 60–68 | `k3d-up` | `k3d cluster create taskflow --wait -p 80:80@server:0 -p 443:443@server:0`, then the /etc/hosts hint | **k3d v5.x has no `--with-ingress-nginx`** (removed upstream) — ingress is K3s's built-in Traefik, exposed via the port-maps. The `|| k3d cluster list` makes a re-run idempotent-ish (cluster exists → list it). The hosts hint needs sudo, so it's printed, not run. |
| 70–82 | `images` | guards on `AUTH0_CLIENT_ID`, builds the 3 images, `k3d image import` ×3 | the web build passes all four `--build-arg`s (3 `NEXT_PUBLIC_*` + `BACKEND_URL=http://taskflow-ts:8000` — the *in-cluster* name, so the baked proxy target is correct inside the cluster). The import is what makes `pullPolicy: Never` work. |
| 84–92 | `helm-deploy` | `kubectl create ns` (idempotent via `--dry-run=client`), `helm upgrade --install` with the three value inputs, then `wait-healthy` | `upgrade --install` = idempotent: first run installs, later runs upgrade. The three value inputs are the left column of the table in 7.10. |
| 94–103 | `argocd-up` | guards on `ARGOCD_PAT`, `helm repo add argocd`, installs the upstream chart in ns `argocd`, creates the `taskflow-repo` Secret | the PAT is a GitHub token with *read* on the repo — ArgoCD clones with it. The Secret is created via `--dry-run=client \| apply` = idempotent upsert. |
| 105–114 | `argocd-sync` | `kubectl apply` the Application, then polls `.status.sync.status/.status.health.status` for `Synced/Healthy`, 60 × 5s | the 5-minute budget matches `wait-healthy`; on timeout it dumps `kubectl get application` and exits 1 — the failure is *visible*, not silent. |
| 116–128 | `wait-healthy` | polls pod Ready conditions, 60 × 5s, breaks at 4/4 | on failure it dumps `get pods -o wide` + the last 15 events — the two artifacts that explain 90% of boot failures. |
| 130–134 | `status` | pods + Application + ingress in one shot | the "is it alive" check; tolerates ArgoCD not being installed yet |
| 136–137 | `k3d-down` | `k3d cluster delete` | tears down cluster + imported images; **the repo is untouched** — everything is reproducible from git |
| 150–210 | `vm-deploy` | guards on `GITHUB_TOKEN`, builds + pushes 3 images to ghcr, creates the `ghcr-pull` secret on the box (from `GHCR_USER` + `GITHUB_TOKEN`), checks k3s/helm/kubectl, ssh's to the box: `git fetch && reset --hard origin/dev`, `helm upgrade --install` with `values.vm.yaml` + ghcr repos + tags + `ingress.host=$(VM_HOST)` + `--set-file`, waits for the rollouts, then street-proofs `https://$(VM_HOST)/workspaces` | the $0 VM path (ADR-016's box, now running k3s). The box gets the app by *pulling the repo and the images* — no artifact shipping. The pull secret is what lets the box fetch the **private** ghcr images. The rollout wait surfaces an `ImagePullBackOff` loudly (not as an opaque tunnel 404); the street proof curls `/workspaces` (the web root 404s for non-JS clients), 24 × 5s, accepts 200 or 204. |

**The loop, as a state machine:**

```
cold Mac ──k3d-up──► cluster ──images──► images-in-cluster ──helm-deploy──► 4/4 Ready (helm in charge)
                                                                                   │
                                                                                   └──argocd-up + argocd-sync──► Synced/Healthy (repo in charge)
                                                                                                            │
                                              push to dev ◄───────────────────────────────────────────────┘
                                                                                                            └─ ArgoCD auto-syncs, selfHeals
```

---

## 8. The Day-23 footguns — why the chart looks the way it does

Four bugs, all found by *deploying*, all now encoded as comments in the files
above. If you ever "simplify" one of these lines, this section is why you shouldn't.

| # | Symptom (as observed on the live cluster) | Root cause | Fix (where it lives) |
|---|---|---|---|
| 1 | `ImagePullBackOff` on a release | `:latest` + default `pullPolicy: Always` → cluster pulls from a registry that doesn't exist | `pullPolicy: Never` in `values.k3d.yaml` (L10–16) **and** `valueFiles: [values.k3d.yaml]` in the Application (L25) — the ArgoCD half is the one that bites *after* the helm half looks fixed |
| 2 | the init Job's `db-push` dies — drizzle-kit: **"Failed to pull schema from the database"** — while the cellar pod sits Running *and* Ready | the Service selector demands *two* labels; the pod template carried only `app: taskflow-cellar` → **zero endpoints** (`get endpoints` → `<none>`). A debug pod proved the rest was fine — DNS resolves, in-pod `psql -h 127.0.0.1` works, postgres listens on 0.0.0.0:5432 — so the gap is the selector match | the pod template carries **both** label sets (`cellar.yaml` L52–56, with the comment); the Service selector matches the pair (L29–31). The most insidious failure mode in K8s: everything green, nothing reachable |
| 3 | init Job's `db-push` connecting with an empty password | `$(VAR)` expansion in a container `value` only sees vars defined *earlier* in the env list; the URL's pieces weren't | the **full** `CELLAR_OWNER_URL` string lives in the Secret (`secrets.yaml`); no `$(…)` expansions anywhere in the chart |
| 4 | checkout 503 "Razorpay is not configured" | the code reads `RAZORPAY_SECRET`; the chart set `RAZORPAY_KEY_SECRET` (the 2026-10-29 gotcha, re-bitten in the chart) | `RAZORPAY_SECRET` in values → Secret → both kitchen env blocks |

**Four more the first real deploy threw up** — these are *operational*, not
file-encoded (there's no line to "simplify"), but they cost the day its
afternoon. Know them before you run the loop on a new machine:

| # | What happened | Why | Remedy |
|---|---|---|---|
| 5 | the first `helm-deploy` died: `server-side apply failed for object taskflow/taskflow-cellar /v1, Kind=Service: … .data: field not declared in schema` | a `data:` field on a **Service** — not in the audited render (no Service carries one; all 12 kinds clean; the conditional ConfigMap behaves), so a since-fixed template wart or a one-off client glitch on the fresh k3s v1.36 cluster | audit the render (`helm template … \| grep -B8 '^data:'`), then **re-run** `make helm-deploy` — the second run applied clean |
| 6 | all four app pods `ImagePullBackOff` (`ErrImageNeverPull`) **after** `make images` reported a successful import | the images weren't in the node's store when the pods were created, despite the import succeeding | `k3d cluster image import <img> -c taskflow` again, then **delete the stuck pods** — a `pullPolicy: Never` pod never re-checks; it sits in BackOff until a *new* pod is scheduled |
| 7 | cellar "healthy" (Job succeeded, 4/4 Running) but `psql` found **no role, no tables, no policies** | the cellar pod was recreated against a **re-provisioned volume** → fresh `initdb` → empty db; the Job's earlier success was against the *old* data directory | the next Job run re-arms schema + RLS (idempotent) — but **the rows are gone**. K3s's default `local-path` StorageClass has `reclaimPolicy: Delete`: delete the PVC (or the cluster) and the data is gone for good. A `k3d-down`/`k3d-up` cycle is a **clean-slate operation, not a migration** |
| 8 | `curl http://localhost/` → **404** on a fully healthy stack | the Ingress routes on the `Host` header (`taskflow.local`); a bare curl sends `Host: localhost` → no route match. (And the docker-compose nodePorts 30080/30081 don't exist on k3d — the door is Traefik on `:80`.) | add `-H "Host: taskflow.local"` to the curl, or `127.0.0.1 taskflow.local` to `/etc/hosts` (sudo) — then a bare `http://localhost/` works |

---

## 9. Verification — what "done" means

**The helm loop — verified on the live cluster** (ran 2026-11-25; re-checked
2026-11-26 with the cluster still up):

| Check | Command | Expected |
|---|---|---|
| pods | `kubectl -n taskflow get pods` | 4/4 Running, Ready ✓ |
| cellar endpoint | `kubectl -n taskflow get endpoints taskflow-cellar` | one `IP:5432` ✓ |
| services | `kubectl -n taskflow get svc` | cellar :5432 · py :8001 · ts :8000 · web :3000 ✓ |
| ingress | `kubectl -n taskflow get ingress` | `taskflow-web` → `taskflow.local` ✓ |
| web | `curl -H "Host: taskflow.local" http://localhost/` | 200 (the Host header is mandatory — without it Traefik 404s, footgun 8) ✓ |
| api | `curl -H "Host: taskflow.local" http://localhost/api/health` | 200 `{"status":"ok"}` ✓ |
| schema | `kubectl -n taskflow exec taskflow-cellar-0 -- psql -U postgres -d taskflow -t -c "SELECT count(*) FROM pg_tables WHERE schemaname='public';"` | 5 ✓ |
| RLS | `… -c "SELECT count(*) FROM pg_policies;"` | 5 ✓ |
| pull policy | `kubectl -n taskflow get deploy -o jsonpath='{range .items[*]}{.spec.template.spec.containers[0].imagePullPolicy}{"\n"}{end}'` | `Never` ×3 ✓ |

**The GitOps loop — built, not yet run.** `argocd-up`/`argocd-sync` exist and
the Application manifest is in the repo, but ArgoCD was never installed on the
cluster (no `argocd` namespace) — the day closed with *helm* in charge. The
GitOps hand-off is the next owed, not a verified fact.

**Two operational notes:**

1. The cluster lives in colima. `colima stop` (or a Mac reboot) kills the whole
   stack; `colima start` brings it all back — k3d, pods, PVC data all persist in
   the VM's disk. *Proven:* a Mac reboot restarted all four pods, and the cellar
   still had its 5 tables. Nothing in this directory needs re-running after a
   cold start *except* `make images` if you changed a Dockerfile (the imported
   images live in the cluster, which persists).
2. The cellar's PVC uses K3s's default **`local-path`** StorageClass
   (`rancher.io/local-path`, `reclaimPolicy: Delete`). The PVC persists across
   pod restarts and colima stop/start — but **delete the PVC (or the cluster)
   and the data is gone for good**: the next boot is a fresh `initdb`, the init
   Job re-arms the schema + RLS, and the app comes up healthy with **zero rows**
   (footgun 7). A `k3d-down`/`k3d-up` cycle is a clean-slate operation, not a
   migration.

---

## 10. What this does *not* do (yet)

- **No CI** — the GitOps loop assumes a human pushes; a pipeline that pushes is
  the next capability, not this day's.
- **No TLS** — Traefik serves plain HTTP on 80; the k3d port-map is localhost-only,
  so the exposure is the terminal, not the internet.
- **No HPA/crash-loop forensics** — replicas are 1; the wait-healthy dump
  (pods + events) is the debugging story.
- **The py kitchen has no Ingress rule** — it is reachable in-cluster (and via
  `kubectl port-forward`) for the golden matrix; routing a public path to it is a
  product decision, not an infra one.

*Derived from the files in this directory + `apps/taskflow/Makefile` +
`docs_v2/notes/day-23-k3s-helm-gitops-2026-11-25-1547.md`. If a file changes,
change this page the same day (ADR-013).*
