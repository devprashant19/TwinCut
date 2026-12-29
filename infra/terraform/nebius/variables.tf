variable "project_id" {
  type        = string
  description = "Authorized Nebius project ID (parent_id)"
}

variable "region" {
  type        = string
  description = "Nebius region (e.g. eu-north1)"
  default     = "eu-north1"
}

variable "subnet_id" {
  type        = string
  description = "Existing private VPC subnet ID for TwinCut lab"
}

variable "owner_label" {
  type        = string
  description = "Named cost/cleanup owner label"
}

variable "expires_at_utc" {
  type        = string
  description = "Mandatory ISO-8601 UTC expiry label for disposable lab resources"
}

variable "worker_platform" {
  type        = string
  description = "CPU-only Nebius compute platform (verified for KVM before apply)"
  default     = "cpu-e2"
}

variable "worker_preset" {
  type        = string
  description = "CPU-only worker preset (8+ vCPU, 16-32 GiB RAM, no GPU)"
  default     = "8vcpu-32gb"
}

variable "mgmt_preset" {
  type        = string
  description = "Management host preset (gateway, web, api, runner, postgres)"
  default     = "4vcpu-16gb"
}

variable "ubuntu_image_family" {
  type        = string
  description = "Ubuntu 24.04 / kernel >= 6.17 compatible image ID or family"
}

variable "operator_ssh_public_key" {
  type        = string
  description = "Authorized operator SSH public key"
  sensitive   = true
}

variable "virtax_worker_disk_gb" {
  type        = number
  description = "SSD size in GiB for Virtax local file pool and OS"
  default     = 120
}

variable "use_service_account_env" {
  type        = bool
  description = "Read service account credentials from NEBIUS_SA_ID, NEBIUS_PUBLIC_KEY_ID, and NEBIUS_PRIVATE_KEY_FILE"
  default     = false
}

variable "enable_management" {
  type        = bool
  description = "Provision the TwinCut management VM (keep false during initial worker-only KVM verification)"
  default     = true
}

variable "worker_public_ip" {
  type        = bool
  description = "Assign a temporary public IP to the worker ONLY during initial Phase 02 capability verification"
  default     = false
}

variable "worker_auto_shutdown_minutes" {
  type        = number
  description = "Automatic OS halt timer in minutes so ephemeral worker compute spend stops inside the time envelope"
  default     = 115
}
