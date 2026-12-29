locals {
  common_labels = {
    app        = "twincut"
    managed_by = "terraform"
    owner      = var.owner_label
    expires_at = var.expires_at_utc
  }
}

resource "nebius_compute_v1_disk" "virtax_worker_boot" {
  name           = "twincut-virtax-worker-boot"
  parent_id      = var.project_id
  size_gibibytes = var.virtax_worker_disk_gb
  type           = "NETWORK_SSD"
  labels         = local.common_labels

  source_image_id     = startswith(var.ubuntu_image_family, "computeimage-") ? var.ubuntu_image_family : null
  source_image_family = startswith(var.ubuntu_image_family, "computeimage-") ? null : { image_family = var.ubuntu_image_family }
}

resource "nebius_compute_v1_disk" "mgmt_boot" {
  count = var.enable_management ? 1 : 0

  name           = "twincut-mgmt-boot"
  parent_id      = var.project_id
  size_gibibytes = 50
  type           = "NETWORK_SSD"
  labels         = merge(local.common_labels, { role = "durable-management" })

  source_image_id     = startswith(var.ubuntu_image_family, "computeimage-") ? var.ubuntu_image_family : null
  source_image_family = startswith(var.ubuntu_image_family, "computeimage-") ? null : { image_family = var.ubuntu_image_family }
}

# Dedicated single-node Virtax KVM worker (private IP in steady state; optional bounded public IP only for initial Phase 02 probe)
resource "nebius_compute_v1_instance" "virtax_worker" {
  name      = "twincut-virtax-worker"
  parent_id = var.project_id
  labels    = merge(local.common_labels, { role = "ephemeral-virtax-worker" })

  resources = {
    platform = var.worker_platform
    preset   = var.worker_preset
  }

  boot_disk = {
    attach_mode = "READ_WRITE"
    existing_disk = {
      id = nebius_compute_v1_disk.virtax_worker_boot.id
    }
  }

  network_interfaces = [
    {
      name              = "eth0"
      subnet_id         = var.subnet_id
      ip_address        = {}
      public_ip_address = var.worker_public_ip ? {} : null
    }
  ]

  cloud_init_user_data = <<-YAML
    #cloud-config
    users:
      - name: operator
        sudo: ALL=(ALL) NOPASSWD:ALL
        ssh_authorized_keys:
          - ${var.operator_ssh_public_key}
    runcmd:
      - [ sh, -c, "shutdown -P +${var.worker_auto_shutdown_minutes} 'TwinCut bounded lab auto-halt timer expired' || true" ]
  YAML
}

# Management host running TLS gateway, Next.js web, Fastify API, single runner, and private PostgreSQL
resource "nebius_compute_v1_instance" "management_host" {
  count = var.enable_management ? 1 : 0

  name      = "twincut-management"
  parent_id = var.project_id
  labels    = merge(local.common_labels, { role = "management" })

  resources = {
    platform = var.worker_platform
    preset   = var.mgmt_preset
  }

  boot_disk = {
    attach_mode = "READ_WRITE"
    existing_disk = {
      id = nebius_compute_v1_disk.mgmt_boot[0].id
    }
  }

  network_interfaces = [
    {
      name              = "eth0"
      subnet_id         = var.subnet_id
      ip_address        = {}
      public_ip_address = {}
    }
  ]

  cloud_init_user_data = <<-YAML
    #cloud-config
    users:
      - name: operator
        sudo: ALL=(ALL) NOPASSWD:ALL
        ssh_authorized_keys:
          - ${var.operator_ssh_public_key}
  YAML
}
