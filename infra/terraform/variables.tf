variable "region" {
  description = "AWS region for every regional resource. CloudFront's certificate must be in us-east-1."
  type        = string
  default     = "us-east-1"
}

variable "project" {
  description = "Prefix for resource names."
  type        = string
  default     = "deeptrace"
}

variable "default_tags" {
  description = "Tags added to every resource that supports them."
  type        = map(string)
  default     = {}
}

variable "resource_names" {
  description = "Overrides for generated names and descriptions. Changing a name or a security group description replaces that resource. Keys are listed in locals.tf."
  type        = map(string)
  default     = {}
}

# --- Domain -----------------------------------------------------------------

variable "domain_name" {
  description = "Public site domain. Its Route 53 hosted zone must already exist (for example, created by Route 53 Registrar)."
  type        = string
}

variable "mail_from_subdomain" {
  description = "Subdomain used as the SES custom MAIL FROM domain."
  type        = string
  default     = "mail"
}

# --- Network ----------------------------------------------------------------

variable "vpc_cidr" {
  type    = string
  default = "10.0.0.0/16"
}

variable "public_subnet" {
  description = "Subnet for the application host."
  type = object({
    cidr = string
    az   = string
    name = optional(string)
  })
  default = { cidr = "10.0.0.0/20", az = "us-east-1a" }
}

variable "db_subnets" {
  description = "Private subnets for the database, keyed by a short label. Use at least two Availability Zones."
  type = map(object({
    cidr = string
    az   = string
    name = optional(string)
  }))
  default = {
    a = { cidr = "10.0.16.0/25", az = "us-east-1a" }
    b = { cidr = "10.0.17.0/25", az = "us-east-1b" }
  }
}

variable "ssh_ipv4_cidrs" {
  description = "IPv4 ranges allowed to SSH to the host. Leave empty to rely on SSM Session Manager only."
  type        = list(string)
  default     = []
}

variable "ssh_ipv6_cidrs" {
  description = "IPv6 ranges allowed to SSH to the host."
  type        = list(string)
  default     = []
}

# --- Application host -------------------------------------------------------

variable "instance_type" {
  description = "GPU host size. g6.xlarge provides one NVIDIA L4 for CUDA model inference."
  type        = string
  default     = "g6.xlarge"
}

variable "ami_id" {
  description = "AMI for the host. Changes after creation are ignored so the running host is never replaced by accident."
  type        = string
}

variable "key_name" {
  description = "Existing EC2 key pair for SSH, or null for none."
  type        = string
  default     = null
}

variable "root_volume_gb" {
  type    = number
  default = 100
}

# --- Database ---------------------------------------------------------------

variable "db_engine_version" {
  type    = string
  default = "17.9"
}

variable "db_min_acu" {
  description = "Aurora Serverless v2 minimum capacity. 0 lets the cluster pause when idle."
  type        = number
  default     = 0
}

variable "db_max_acu" {
  type    = number
  default = 4
}

variable "db_auto_pause_seconds" {
  description = "Idle time before a 0-ACU cluster pauses."
  type        = number
  default     = 1800
}

variable "db_master_username" {
  type    = string
  default = "deeptrace"
}

variable "db_master_password" {
  description = "Master password, used only when the cluster is created. Supply it with TF_VAR_db_master_password; never put it in a file."
  type        = string
  default     = null
  sensitive   = true
}

variable "db_backup_retention_days" {
  type    = number
  default = 7
}

# --- Storage ----------------------------------------------------------------

variable "media_bucket_name" {
  description = "Globally unique S3 bucket name for uploaded recordings."
  type        = string
}

variable "media_noncurrent_days" {
  description = "Days to keep a deleted or overwritten recording before it is removed for good."
  type        = number
  default     = 90
}

# --- Sign-in ----------------------------------------------------------------

variable "cognito_domain_prefix" {
  description = "Prefix for the Cognito hosted sign-in domain (<prefix>.auth.<region>.amazoncognito.com)."
  type        = string
}

variable "cognito_extra_callback_urls" {
  description = "Additional OAuth callback URLs, such as http://localhost:3000/auth/callback/ for local testing."
  type        = list(string)
  default     = []
}

variable "cognito_extra_logout_urls" {
  type    = list(string)
  default = []
}

# --- CI/CD ------------------------------------------------------------------

variable "github_oidc_subject" {
  description = "GitHub OIDC token subject allowed to deploy, for example repo:<owner>/<repo>:ref:refs/heads/main."
  type        = string
}

variable "model_assets_key" {
  description = "S3 key of the model-asset bundle the deploy workflow downloads."
  type        = string
  default     = "ci/model-assets.tgz"
}

# --- Case Assistant ---------------------------------------------------------

variable "bedrock_models" {
  description = "Bedrock models the Case Assistant may call, as cross-region inference profile IDs."
  type        = list(string)
  default = [
    "us.amazon.nova-lite-v1:0",
    "us.anthropic.claude-haiku-4-5-20251001-v1:0",
  ]
}
