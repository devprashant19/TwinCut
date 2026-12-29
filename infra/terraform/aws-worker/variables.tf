variable "aws_region" {
  type        = string
  description = "AWS region with 8+ vCPU quota and M8i/C8i/R8i availability (e.g. us-east-1 or us-east-2)"
  default     = "us-east-1"
}

variable "instance_type" {
  type        = string
  description = "8th-gen Intel EC2 type supporting nested_virtualization (m8i-flex.2xlarge or m8i.2xlarge for 8 vCPU / 32 GiB)"
  default     = "m8i-flex.2xlarge"
}

variable "enable_nested_virtualization" {
  type        = bool
  description = "Explicitly enable EC2 nested virtualization (L1 KVM) for Virtax microVMs"
  default     = true
}

variable "use_spot" {
  type        = bool
  description = "Use EC2 Spot market for bounded cost reduction (false uses On-Demand for zero interruption)"
  default     = false
}

variable "root_volume_gb" {
  type        = number
  description = "Encrypted gp3 SSD root volume size in GiB for Ubuntu OS and Virtax file pool"
  default     = 120
}

variable "ubuntu_ami_id" {
  type        = string
  description = "Optional pinned Ubuntu 24.04 x86_64 AMI ID; empty resolves latest Canonical Noble AMI"
  default     = ""
}

variable "owner_label" {
  type        = string
  description = "Named cost and cleanup owner tag"
}

variable "expected_account_id" {
  type        = string
  description = "Mandatory 12-digit AWS account guard; provisioning aborts if active caller account differs"
  default     = ""
}

variable "expires_at_utc" {
  type        = string
  description = "Mandatory ISO-8601 UTC deadline (YYYY-MM-DDTHH:MM:SSZ) enforced by AWS EventBridge Scheduler"
}

variable "operator_ssh_public_key" {
  type        = string
  description = "Authorized operator Ed25519 SSH public key"
  sensitive   = true
}

variable "operator_ssh_cidr" {
  type        = string
  description = "Explicit /32 operator CIDR allowed to reach TCP 22 SSH during setup"
}

variable "management_public_ip_cidr" {
  type        = string
  description = "Explicit /32 CIDR of the Nebius management host allowed to establish the WireGuard UDP tunnel"
}

variable "wireguard_listen_port" {
  type        = number
  description = "WireGuard UDP port exposed ONLY to management_public_ip_cidr"
  default     = 51820
}

variable "wireguard_worker_ip" {
  type        = string
  description = "Private WireGuard overlay IP/CIDR assigned to this Virtax worker"
  default     = "10.99.0.2/24"
}

variable "wireguard_mgmt_ip" {
  type        = string
  description = "Private WireGuard overlay IP/CIDR of the Nebius management runner peer"
  default     = "10.99.0.1/32"
}
