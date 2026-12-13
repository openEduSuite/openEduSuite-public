<!--
SPDX-FileCopyrightText: 2026 openEduSuite Contributors
SPDX-License-Identifier: Apache-2.0
-->

# One Campus, Several Clusters — How openEduSuite Can Federate

*How the openEduSuite platform can join the compute of a second university
cluster — and which technology gets us there.*

> Status note: the federation direction below is **pre-decision**. No
> production cluster is federated yet. This article lays out the options so
> participating institutions can pick a target picture before any
> cross-cluster traffic is designed.

---

## Why federate?

A single openEduSuite deployment runs one Kubernetes cluster per institution.
Some institutions have plenty of CPU but no GPUs; others have GPU nodes but
run the portal on a small cluster. A **federation** lets the portal stay at one
site while a workload (a Jupyter/Selkies session, a model inference pod) is
placed on the *other* cluster's resources — without the user noticing.

The headline use case:

> **Portal at site A, GPU at site B** — a user logs in once, launches a
> desktop or notebook session from the portal, and that session's pod is
> scheduled on the GPU cluster of a partner institution.

Nothing personal leaves the home cluster: authentication, the portal and the
file services stay local. Only the *compute* of one session crosses the
border. This keeps the sovereignty principle intact while making scarce
hardware shareable.

## The options at a glance

There are three realistic ways to connect two openEduSuite clusters. They
differ in how much plumbing each side must adopt — and in how "real" the mesh
feels.

| Option | What it is | Change needed | Mesh feel |
|---|---|---|---|
| **A. Cilium ClusterMesh** | True layer-3 mesh: pods on cluster A can address pods on cluster B by IP, with identity-based policy. | Replace the CNI on **both** clusters with Cilium, enable ClusterMesh. | Strongest: a genuine multi-cluster network. |
| **B. Istio multi-cluster** | Service discovery + mutual TLS across clusters, routed through an east-west gateway. No CNI change. | Add an east-west gateway + remote-cluster secret; the platform already runs Istio in the reference cluster. | Service-mesh: discovery, mTLS, traffic policy — but no raw pod-IP reachability. |
| **C. Ingress / DNS federation** | Each cluster keeps its own ingress; the calling site points a route at the partner's public endpoint. | Near zero: a reverse-proxy route and a DNS name. | Weakest: no discovery, no mesh — just a URL that forwards. |

### A. Cilium ClusterMesh — the strategic end state

Cilium replaces the cluster network with an eBPF-based overlay and can mesh
several clusters into one virtual network ("ClusterMesh"). Pods keep their
real IPs across sites, services are global, and network policy follows the
workload identity.

- **Cost:** a CNI migration. The reference cluster runs k3s with the default
  (flannel) CNI today; moving to Cilium is a planned, scheduled change on
  **every** node and a change to the ingress path. It is a project, not a
  switch.
- **When it pays off:** when you want many-to-many federation, identity-aware
  policy, and pod-to-pod services across sites — the full "multi-cluster"
  vision.
- **Prerequisite on the partner side:** Cilium + ClusterMesh peering, and a
  private east-west tunnel (or similar) between the two clusters.

### B. Istio multi-cluster — the pragmatic route

The reference openEduSuite cluster (a three-node bare-metal k3s stack) runs
Istio. Istio's multi-cluster
mode lets two clusters share service discovery and talk over mutual TLS,
without touching the CNI at all. The calling site adds an east-west gateway
and a remote-cluster secret; the target cluster exposes its services through
that gateway.

- **Cost:** small. No CNI change, no node migration. The federation is
  expressed as Istio configuration.
- **Trade-off:** no direct pod-IP reachability across sites. Services are
  reached as mesh services through the gateway. For the portal/session use
  case (browser → BFF → remote session) that is plenty.
- **When it pays off:** when you want the *demo* working this quarter on top of
  infrastructure you already run.

### C. Ingress / DNS federation — the fastest demo

Every cluster keeps its own ingress. The home cluster simply proxies a route
to the partner's public endpoint (a DNS name behind the partner's ingress).
The user still logs in at home; the session lands on the partner cluster
because the route says so.

- **Cost:** almost nothing — one reverse-proxy route and one DNS record.
- **Trade-off:** no service discovery, no mTLS, no policy propagation. SSO and
  token exchange must be wired explicitly per service.
- **When it pays off:** when you want to *show* the concept in a week.

## Recommendation

1. **Show the concept now** with option **C** — fastest to a working demo, and
   it exercises the whole portal → BFF → remote-session path.
2. **Build the mesh on Istio** (option **B**) as the target architecture — it
   reuses the service mesh the platform already runs and avoids a risky CNI
   migration.
3. **Consider Cilium ClusterMesh** (option **A**) as the strategic end state,
   only after a dedicated CNI-upgrade window and a partner that is ready for
   the same change.

The decision gate is open: which picture should we commit to? The answer
depends on how far the federation is expected to go — one borrowed GPU pool
today, or a permanent multi-cluster platform tomorrow.

## What this means for collaborators

If your institution wants to join the federation, the questions we need
answered first are the same for everyone:

- Which **CNI** does your cluster run today?
- Which **Pod / Service CIDRs** are in use (overlaps must be avoided)?
- Is there a **private inter-site connection** (VPN / DFN / other), and who
  terminates it?
- Do you want to run a **full openEduSuite deployment** locally, or only lend
  compute to a partner portal?
- Is a **service mesh** (Istio) present or desired?
- Who are the **network, Kubernetes-admin and security contacts**?
- Which **data** may cross the border? (Session compute: yes. Personal data:
  only with explicit agreement.)

Answer these and a concrete federation runbook can be drawn up for your
cluster pair.

---

*openEduSuite is open source (Apache-2.0). The deployment artifacts used here
— the portal, the BFF, the Helm charts — are published in the public
distribution repository. This article describes an in-progress direction;
nothing here is production-verified.*
