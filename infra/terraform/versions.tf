terraform {
  required_version = ">= 1.6"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }

  # State is local by default and must never be committed (see .gitignore).
  # A team sharing this stack should move it to an S3 backend with locking.
}

provider "aws" {
  region = var.region

  default_tags {
    tags = var.default_tags
  }
}

data "aws_caller_identity" "current" {}
