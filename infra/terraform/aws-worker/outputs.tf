output "worker_instance_id" {
  description = "EC2 instance ID of the AWS Virtax worker"
  value       = aws_instance.virtax_worker.id
}

output "worker_wireguard_endpoint_hint" {
  description = "Private WireGuard overlay address where Virtax binds inside wg0"
  value       = split("/", var.wireguard_worker_ip)[0]
}

output "auto_terminate_schedule_arn" {
  description = "ARN of the external AWS EventBridge Scheduler rule that terminates the worker at expires_at_utc"
  value       = aws_scheduler_schedule.worker_auto_terminate.arn
}
