"""Read-only Nebius multi-region quota, independent inventory, and external TTL reaper helper.

Reads credentials strictly from environment variables (NEBIUS_SA_ID, NEBIUS_PUBLIC_KEY_ID,
NEBIUS_PRIVATE_KEY_FILE). Never embeds or prints private keys or tokens.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import grpc
from nebius.sdk import SDK
from nebius.api.nebius.compute.v1 import (
    DeleteDiskRequest,
    DeleteInstanceRequest,
    DiskServiceClient,
    DiskSnapshotServiceClient,
    FilesystemServiceClient,
    InstanceServiceClient,
    ListDisksRequest,
    ListDiskSnapshotsRequest,
    ListFilesystemsRequest,
    ListInstancesRequest,
    ListPlatformsRequest,
    PlatformServiceClient,
)
from nebius.api.nebius.iam.v2 import ListProjectsRequest, ProjectServiceClient
from nebius.api.nebius.quotas.v1 import ListQuotaAllowancesRequest, QuotaAllowanceServiceClient
from nebius.api.nebius.storage.v1 import BucketServiceClient, ListBucketsRequest
from nebius.api.nebius.vpc.v1 import AllocationServiceClient, ListAllocationsRequest


async def safe_call(coro: Any) -> dict[str, Any]:
    """Execute one Nebius RPC cleanly and return structured status without throwing."""
    try:
        return {"ok": True, "data": await coro}
    except Exception as exc:
        msg = str(exc).splitlines()[0] if str(exc) else type(exc).__name__
        return {"ok": False, "error": msg}


def extract_labels(item: Any) -> dict[str, str]:
    """Extract string label map from Nebius resource metadata."""
    meta = getattr(item, "metadata", None)
    labels = getattr(meta, "labels", None) if meta else None
    return {str(k): str(v) for k, v in dict(labels).items()} if labels else {}


async def gather_inventory(sdk: SDK, tenant_id: str, project_id: str | None) -> dict[str, Any]:
    """Collect tenant quotas, project list, and live Compute/Storage/VPC resources."""
    proj_cli = ProjectServiceClient(sdk)
    quota_cli = QuotaAllowanceServiceClient(sdk)
    inst_cli = InstanceServiceClient(sdk)
    disk_cli = DiskServiceClient(sdk)
    snap_cli = DiskSnapshotServiceClient(sdk)
    fs_cli = FilesystemServiceClient(sdk)
    plat_cli = PlatformServiceClient(sdk)
    bucket_cli = BucketServiceClient(sdk)
    alloc_cli = AllocationServiceClient(sdk)

    projects: list[dict[str, Any]] = []
    if tenant_id:
        res = await safe_call(proj_cli.list(ListProjectsRequest(parent_id=tenant_id)))
        if res["ok"]:
            for p in res["data"].items:
                projects.append(
                    {
                        "id": p.metadata.id,
                        "name": p.metadata.name,
                        "region": getattr(p.spec, "region", None),
                    }
                )
    if not projects and project_id:
        projects.append({"id": project_id, "name": project_id, "region": None})

    region_vcpu_quotas: list[dict[str, Any]] = []
    if tenant_id:
        q_res = await safe_call(quota_cli.list(ListQuotaAllowancesRequest(parent_id=tenant_id)))
        if q_res["ok"]:
            for q in q_res["data"].items:
                if q.metadata.name == "compute.instance.non-gpu.vcpu":
                    region_vcpu_quotas.append(
                        {
                            "region": getattr(q.spec, "region", None),
                            "name": q.metadata.name,
                            "limit": getattr(q.spec, "limit", None),
                            "usage": getattr(q.status, "usage", None),
                        }
                    )

    resources: list[dict[str, Any]] = []
    project_summaries: list[dict[str, Any]] = []
    for p in projects:
        pid = p["id"]
        counts: dict[str, int] = {}
        for kind, fn in [
            ("instance", inst_cli.list(ListInstancesRequest(parent_id=pid))),
            ("disk", disk_cli.list(ListDisksRequest(parent_id=pid))),
            ("snapshot", snap_cli.list(ListDiskSnapshotsRequest(parent_id=pid))),
            ("filesystem", fs_cli.list(ListFilesystemsRequest(parent_id=pid))),
            ("bucket", bucket_cli.list(ListBucketsRequest(parent_id=pid))),
            ("allocation", alloc_cli.list(ListAllocationsRequest(parent_id=pid))),
        ]:
            r = await safe_call(fn)
            if r["ok"]:
                items = list(r["data"].items)
                counts[kind] = len(items)
                for it in items:
                    resources.append(
                        {
                            "kind": kind,
                            "id": it.metadata.id,
                            "name": it.metadata.name,
                            "projectId": pid,
                            "region": p.get("region"),
                            "labels": extract_labels(it),
                        }
                    )
            else:
                counts[kind] = -1

        plat_r = await safe_call(plat_cli.list(ListPlatformsRequest(parent_id=pid)))
        cpu_platforms = (
            sorted([pl.metadata.name for pl in plat_r["data"].items if str(pl.metadata.name).startswith("cpu-")])
            if plat_r["ok"]
            else []
        )
        project_summaries.append({**p, "counts": counts, "cpuPlatforms": cpu_platforms})

    return {
        "capturedAtUtc": datetime.now(timezone.utc).isoformat(),
        "tenantId": tenant_id or None,
        "regionVcpuQuotas": sorted(region_vcpu_quotas, key=lambda x: str(x.get("region") or "")),
        "projects": project_summaries,
        "resources": resources,
    }


async def delete_resources(sdk: SDK, instances: list[str], disks: list[str]) -> dict[str, Any]:
    """Delete expired ephemeral worker instances first, then ephemeral disks."""
    inst_cli = InstanceServiceClient(sdk)
    disk_cli = DiskServiceClient(sdk)
    results: list[dict[str, Any]] = []

    for iid in instances:
        res = await safe_call(inst_cli.delete(DeleteInstanceRequest(id=iid)))
        results.append({"kind": "instance", "id": iid, **({"ok": True} if res["ok"] else res)})
        if res["ok"]:
            op = res["data"]
            if hasattr(op, "wait"):
                await safe_call(op.wait())

    for did in disks:
        res = await safe_call(disk_cli.delete(DeleteDiskRequest(id=did)))
        results.append({"kind": "disk", "id": did, **({"ok": True} if res["ok"] else res)})

    return {"deleted": results}


def build_sdk() -> SDK:
    """Create authenticated Nebius SDK instance from environment variables."""
    sa_id = os.environ.get("NEBIUS_SA_ID", "").strip()
    pub_id = os.environ.get("NEBIUS_PUBLIC_KEY_ID", "").strip()
    priv_path = os.environ.get("NEBIUS_PRIVATE_KEY_FILE", "").strip()
    if not (sa_id and pub_id and priv_path and Path(priv_path).is_file()):
        raise RuntimeError("Missing NEBIUS_SA_ID, NEBIUS_PUBLIC_KEY_ID, or readable NEBIUS_PRIVATE_KEY_FILE")
    return SDK(
        user_agent_prefix="twincut-reaper/1.0",
        tls_credentials=grpc.ssl_channel_credentials(),
        service_account_id=sa_id,
        service_account_public_key_id=pub_id,
        service_account_private_key_file_name=Path(priv_path),
    )


async def async_main() -> int:
    parser = argparse.ArgumentParser(description="TwinCut independent Nebius cloud inventory & external TTL reaper")
    parser.add_argument("--tenant-id", default=os.environ.get("NEBIUS_TENANT_ID", ""))
    parser.add_argument("--project-id", default=os.environ.get("NEBIUS_PROJECT_ID", ""))
    parser.add_argument("--delete-instances", nargs="*", default=[])
    parser.add_argument("--delete-disks", nargs="*", default=[])
    args = parser.parse_args()

    sdk = build_sdk()
    try:
        if args.delete_instances or args.delete_disks:
            out = await delete_resources(sdk, args.delete_instances, args.delete_disks)
        else:
            out = await gather_inventory(sdk, args.tenant_id, args.project_id or None)
        print(json.dumps(out, indent=2, default=str))
        return 0
    finally:
        await sdk.close()


if __name__ == "__main__":
    raise SystemExit(asyncio.run(async_main()))
