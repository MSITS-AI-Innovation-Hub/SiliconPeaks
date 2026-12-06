# Values to copy into infra/ec2/.env and the GitHub repository settings.

output "site_url" {
  value = local.site_url
}

output "host_public_ip" {
  value = aws_eip.app.public_ip
}

output "database_writer_endpoint" {
  description = "Host for DEEPTRACE_DATABASE_URL."
  value       = aws_rds_cluster.db.endpoint
}

output "media_bucket" {
  description = "DEEPTRACE_S3_BUCKET"
  value       = aws_s3_bucket.media.bucket
}

output "cognito_user_pool_id" {
  description = "DEEPTRACE_COGNITO_USER_POOL_ID"
  value       = aws_cognito_user_pool.main.id
}

output "cognito_app_client_id" {
  description = "DEEPTRACE_COGNITO_APP_CLIENT_ID"
  value       = aws_cognito_user_pool_client.web.id
}

output "cognito_domain" {
  description = "DEEPTRACE_COGNITO_DOMAIN"
  value       = "${aws_cognito_user_pool_domain.main.domain}.auth.${var.region}.amazoncognito.com"
}

output "ecr_repositories" {
  value = { for key, repo in aws_ecr_repository.app : key => repo.repository_url }
}

output "github_deploy_role_arn" {
  description = "Role the deploy workflow assumes."
  value       = aws_iam_role.github_deploy.arn
}
