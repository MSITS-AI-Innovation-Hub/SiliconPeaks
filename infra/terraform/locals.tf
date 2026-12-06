locals {
  account_id = data.aws_caller_identity.current.account_id

  # Default names; var.resource_names overrides any of them.
  names = merge({
    vpc              = "${var.project}-vpc"
    public_subnet    = "${var.project}-public"
    db_route_table   = "${var.project}-db"
    instance         = "${var.project}-app"
    ssh_sg           = "${var.project}-ssh"
    ssh_sg_desc      = "SSH to the DeepTrace host from approved addresses"
    origin_sg        = "${var.project}-cloudfront"
    origin_sg_desc   = "CloudFront to the DeepTrace frontend (3000) and API (8000)"
    app_db_sg        = "${var.project}-app-to-db"
    app_db_sg_desc   = "Lets the DeepTrace host reach the Aurora cluster"
    db_sg            = "${var.project}-db"
    db_sg_desc       = "Allows PostgreSQL only from the DeepTrace host"
    app_db_rule_desc = "PostgreSQL to the Aurora cluster"
    db_rule_desc     = "PostgreSQL from the DeepTrace host"
    db_subnet_group  = "${var.project}-db"
    db_subnet_desc   = "Private subnets for the DeepTrace Aurora cluster"
    db_cluster       = "${var.project}-aurora"
    db_instance      = "${var.project}-aurora-instance-1"
    app_role         = "${var.project}-ec2"
    app_role_desc    = "DeepTrace host: pull images, store media, call Bedrock, send email"
    ssm_role         = "${var.project}-ec2-ssm"
    deploy_role      = "github-${var.project}-deploy"
    user_pool        = "${var.project}-users"
    user_pool_client = "${var.project}-web"
    cdn_cache_policy = "${var.project}-cdn-api-no-cache"
    cdn_comment      = "DeepTrace ${var.domain_name}"
  }, var.resource_names)

  site_url      = "https://${var.domain_name}"
  mail_from     = "${var.mail_from_subdomain}.${var.domain_name}"
  ecr_repos     = toset(["backend", "frontend"])
  callback_urls = concat(var.cognito_extra_callback_urls, ["${local.site_url}/auth/callback/"])
  logout_urls   = concat(var.cognito_extra_logout_urls, ["${local.site_url}/signin/"])
}
