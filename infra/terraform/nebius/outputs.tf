output "virtax_worker_id" {
  description = "Resource ID of the dedicated Virtax worker instance"
  value       = one(nebius_compute_v1_instance.virtax_worker[*].id)
}

output "management_host_id" {
  description = "Resource ID of the TwinCut management instance"
  value       = one(nebius_compute_v1_instance.management_host[*].id)
}
