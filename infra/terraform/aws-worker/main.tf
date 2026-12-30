data "aws_caller_identity" "current" {}

data "aws_ami" "ubuntu_noble" {
  most_recent = true
  owners      = ["099720109477"] # Canonical

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"]
  }

  filter {
    name   = "virtualization-type"
    values = ["hvm"]
  }
}

locals {
  resolved_ami = var.ubuntu_ami_id != "" ? var.ubuntu_ami_id : data.aws_ami.ubuntu_noble.id

  common_tags = {
    App       = "twincut"
    ManagedBy = "terraform"
    Owner     = var.owner_label
    ExpiresAt = var.expires_at_utc
    Role      = "ephemeral-virtax-worker"
  }

  worker_cloud_init = join("\n", [
    "#cloud-config",
    "package_update: true",
    "packages:",
    "  - wireguard",
    "  - ufw",
    "users:",
    "  - name: twincut",
    "    sudo: ALL=(ALL) NOPASSWD:ALL",
    "    shell: /bin/bash",
    "    ssh_authorized_keys:",
    "      - ${trimspace(var.operator_ssh_public_key)}",
    "runcmd:",
    "  - [ ufw, allow, \"22/tcp\" ]",
    "  - [ ufw, allow, \"${var.wireguard_listen_port}/udp\" ]",
    "  - [ ufw, allow, in, on, wg0, to, any, port, \"7400\", proto, tcp ]",
    "  - [ ufw, --force, enable ]",
    "  - [ iptables, -I, OUTPUT, 1, -d, \"169.254.169.254/32\", -m, owner, !, --uid-owner, root, -j, DROP ]",
    "",
  ])
}

resource "aws_vpc" "worker" {
  cidr_block           = "10.88.0.0/24"
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = merge(local.common_tags, { Name = "twincut-aws-worker-vpc" })
}

resource "aws_internet_gateway" "worker" {
  vpc_id = aws_vpc.worker.id
  tags   = merge(local.common_tags, { Name = "twincut-aws-worker-igw" })
}

resource "aws_subnet" "worker_public" {
  vpc_id                  = aws_vpc.worker.id
  cidr_block              = "10.88.0.0/26"
  map_public_ip_on_launch = true
  tags                    = merge(local.common_tags, { Name = "twincut-aws-worker-subnet" })
}

resource "aws_route_table" "worker" {
  vpc_id = aws_vpc.worker.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.worker.id
  }

  tags = merge(local.common_tags, { Name = "twincut-aws-worker-rt" })
}

resource "aws_route_table_association" "worker" {
  subnet_id      = aws_subnet.worker_public.id
  route_table_id = aws_route_table.worker.id
}

# Strict boundary: allow SSH from operator /32 and WireGuard UDP strictly from Nebius management /32.
# Virtax port 7400 MUST NEVER be exposed publicly here; traffic arrives solely over encrypted wg0.
resource "aws_security_group" "virtax_worker" {
  name        = "twincut-aws-virtax-worker-sg"
  description = "Allows SSH from operator and WireGuard UDP from Nebius management host only; blocks public Virtax API"
  vpc_id      = aws_vpc.worker.id

  tags = merge(local.common_tags, { Name = "twincut-aws-virtax-worker-sg" })
}

resource "aws_vpc_security_group_ingress_rule" "ssh_operator" {
  security_group_id = aws_security_group.virtax_worker.id
  description       = "Operator SSH bootstrap & preflight"
  from_port         = 22
  to_port           = 22
  ip_protocol       = "tcp"
  cidr_ipv4         = var.operator_ssh_cidr
  tags              = local.common_tags
}

resource "aws_vpc_security_group_ingress_rule" "wireguard_mgmt" {
  security_group_id = aws_security_group.virtax_worker.id
  description       = "Encrypted WireGuard tunnel from Nebius management host only"
  from_port         = var.wireguard_listen_port
  to_port           = var.wireguard_listen_port
  ip_protocol       = "udp"
  cidr_ipv4         = var.management_public_ip_cidr
  tags              = local.common_tags
}

resource "aws_vpc_security_group_egress_rule" "outbound_all" {
  security_group_id = aws_security_group.virtax_worker.id
  description       = "Outbound updates, OCI image pulls, and WireGuard return traffic"
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
  tags              = local.common_tags
}

resource "aws_instance" "virtax_worker" {
  ami                         = local.resolved_ami
  instance_type               = var.instance_type
  subnet_id                   = aws_subnet.worker_public.id
  vpc_security_group_ids      = [aws_security_group.virtax_worker.id]
  associate_public_ip_address = true
  user_data_base64            = base64encode(local.worker_cloud_init)
  user_data_replace_on_change = true

  dynamic "cpu_options" {
    for_each = var.enable_nested_virtualization ? [1] : []
    content {
      nested_virtualization = "enabled"
    }
  }

  lifecycle {
    precondition {
      condition     = var.expected_account_id == "" || data.aws_caller_identity.current.account_id == var.expected_account_id
      error_message = "Refusing AWS provisioning: active caller account does not match expected_account_id."
    }
  }

  dynamic "instance_market_options" {
    for_each = var.use_spot ? [1] : []
    content {
      market_type = "spot"
      spot_options {
        instance_interruption_behavior = "terminate"
      }
    }
  }

  # Enforce IMDSv2 + hop limit 1 so nested L2 microVMs cannot query L1 host instance metadata
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = var.root_volume_gb
    encrypted             = true
    delete_on_termination = true
  }

  tags        = merge(local.common_tags, { Name = "twincut-aws-virtax-worker" })
  volume_tags = merge(local.common_tags, { Name = "twincut-aws-virtax-worker-root" })
}

# Cloud-native external automatic termination via AWS EventBridge Scheduler (independent of local PC or guest OS)
data "aws_iam_policy_document" "scheduler_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["scheduler.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "worker_terminator" {
  name_prefix        = "twincut-ec2-reaper-"
  assume_role_policy = data.aws_iam_policy_document.scheduler_assume.json
  tags               = local.common_tags
}

data "aws_iam_policy_document" "worker_terminator" {
  statement {
    actions   = ["ec2:TerminateInstances"]
    resources = [aws_instance.virtax_worker.arn]
  }
}

resource "aws_iam_role_policy" "worker_terminator" {
  name   = "terminate-owned-virtax-worker"
  role   = aws_iam_role.worker_terminator.id
  policy = data.aws_iam_policy_document.worker_terminator.json
}

resource "aws_scheduler_schedule" "worker_auto_terminate" {
  name_prefix                  = "twincut-reap-"
  schedule_expression          = "at(${trimsuffix(var.expires_at_utc, "Z")})"
  schedule_expression_timezone = "UTC"
  action_after_completion      = "DELETE"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = "arn:aws:scheduler:::aws-sdk:ec2:terminateInstances"
    role_arn = aws_iam_role.worker_terminator.arn
    input    = jsonencode({ InstanceIds = [aws_instance.virtax_worker.id] })
  }
}
