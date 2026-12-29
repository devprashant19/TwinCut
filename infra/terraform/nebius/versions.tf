terraform {
  required_version = ">= 1.8.0"

  required_providers {
    nebius = {
      source  = "nebius/nebius"
      version = "~> 0.6.8"
    }
  }
}

provider "nebius" {
  # Credentials supplied externally via NEBIUS_IAM_TOKEN, ~/.nebius profile,
  # or NEBIUS_SA_ID / NEBIUS_PUBLIC_KEY_ID / NEBIUS_PRIVATE_KEY_FILE when use_service_account_env=true.
  service_account = var.use_service_account_env ? {
    account_id_env       = "NEBIUS_SA_ID"
    public_key_id_env    = "NEBIUS_PUBLIC_KEY_ID"
    private_key_file_env = "NEBIUS_PRIVATE_KEY_FILE"
  } : null
}
