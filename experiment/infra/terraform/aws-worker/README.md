# TwinCut Hybrid AWS Virtax Worker (Terraform)

Fallback KVM worker module used when Nebius Cloud hypervisors do not expose nested virtualization (`svm`/`vmx`), while retaining Nebius for the management host, control API, Next.js dashboard, PostgreSQL journal, and S3 object storage.

## Hardware & Nested Virtualization
- Uses AWS 8th-gen Intel instances (`m8i-flex.2xlarge` or `m8i.2xlarge`: 8 vCPU, 32 GiB RAM) with `cpu_options.nested_virtualization = "enabled"`.
- Requires Terraform AWS provider `>= 6.33.0`.
- Attaches an encrypted `120 GiB` `gp3` volume with `delete_on_termination = true` and IMDSv2 (`http_put_response_hop_limit = 1`).

## Private Connectivity (WireGuard + No Public Virtax API)
- Security group permits inbound TCP `22` strictly from `operator_ssh_cidr` and UDP `51820` strictly from `management_public_ip_cidr`.
- TCP `7400` (`VIRTAX_API`) is **never** opened in AWS security groups; Virtax listens exclusively on the `wg0` WireGuard tunnel (`10.99.0.2:7400`) reachable only from the Nebius management peer (`10.99.0.1`).

## Validation & External Reaper
- Keep `.tfstate` outside Git and enforce bounded deadlines externally via `make -C experiment aws-inventory` and `make -C experiment aws-reap`.
