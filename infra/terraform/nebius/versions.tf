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
  # Credentials supplied externally via NEBIUS_IAM_TOKEN / Nebius CLI profile / service account JSON
}
