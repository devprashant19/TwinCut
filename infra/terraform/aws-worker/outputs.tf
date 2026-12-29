output "worker_instance_id" {
  description = "EC2 instance ID of the AWS Virtax worker"
  value       = aws_instance.virtax_worker.id
}

output "worker_wireguard_endpoint_hint" {
  description = "Private WireGuard overlay address where Virtax binds inside wg0"
  value       = split("/", var.wireguard_worker_ip)[0]
}
