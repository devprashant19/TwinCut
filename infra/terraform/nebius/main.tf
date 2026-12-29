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
  name           = "twincut-mgmt-boot"
  parent_id      = var.project_id
  size_gibibytes = 50
  type           = "NETWORK_SSD"
  labels         = merge(local.common_labels, { role = "durable-management" })

  source_image_id     = startswith(var.ubuntu_image_family, "computeimage-") ? var.ubuntu_image_family : null
  source_image_family = startswith(var.ubuntu_image_family, "computeimage-") ? null : { image_family = var.ubuntu_image_family }
}

# Dedicated single-node Virtax KVM worker (no public IP; reachable only from private management subnet)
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
      name       = "eth0"
      subnet_id  = var.subnet_id
      ip_address = {}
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

# Management host running TLS gateway, Next.js web, Fastify API, single runner, and private PostgreSQL
resource "nebius_compute_v1_instance" "management_host" {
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
      id = nebius_compute_v1_disk.mgmt_boot.id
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
