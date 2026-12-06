data "aws_iam_policy_document" "ec2_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

# --- Application host role ----------------------------------------------------

resource "aws_iam_role" "app" {
  name               = local.names.app_role
  description        = local.names.app_role_desc
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}

resource "aws_iam_instance_profile" "app" {
  name = aws_iam_role.app.name
  role = aws_iam_role.app.name
}

resource "aws_iam_role_policy_attachment" "app_ecr" {
  role       = aws_iam_role.app.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly"
}

resource "aws_iam_role_policy" "app_media_bedrock" {
  name = "DeepTraceMediaBedrock"
  role = aws_iam_role.app.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "Media"
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:GetObject", "s3:DeleteObject", "s3:AbortMultipartUpload"]
        Resource = "${aws_s3_bucket.media.arn}/deeptrace/*"
      },
      {
        Sid    = "CaseAssistant"
        Effect = "Allow"
        Action = "bedrock:InvokeModel"
        # Cross-region inference profiles, plus the foundation models they route to.
        Resource = concat(
          [for model in var.bedrock_models : "arn:aws:bedrock:${var.region}:${local.account_id}:inference-profile/${model}"],
          [for model in var.bedrock_models : "arn:aws:bedrock:*::foundation-model/${trimprefix(model, "us.")}"],
        )
      },
    ]
  })
}

resource "aws_iam_role_policy" "app_send_email" {
  name = "sendemail"
  role = aws_iam_role.app.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "ses:SendEmail", Resource = "*" },
      # Look up recipients' addresses and group members for notifications.
      { Effect = "Allow", Action = ["cognito-idp:AdminGetUser", "cognito-idp:ListUsersInGroup"], Resource = "*" },
    ]
  })
}

# --- Optional SSM role --------------------------------------------------------
# Session Manager and the CloudWatch agent. Attach this profile instead of SSH if preferred.

resource "aws_iam_role" "ssm" {
  name               = local.names.ssm_role
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}

resource "aws_iam_instance_profile" "ssm" {
  name = aws_iam_role.ssm.name
  role = aws_iam_role.ssm.name
}

resource "aws_iam_role_policy_attachment" "ssm_core" {
  role       = aws_iam_role.ssm.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy_attachment" "ssm_cloudwatch" {
  role       = aws_iam_role.ssm.name
  policy_arn = "arn:aws:iam::aws:policy/CloudWatchAgentServerPolicy"
}

# --- GitHub Actions deploy role -----------------------------------------------

resource "aws_iam_openid_connect_provider" "github" {
  url             = "https://token.actions.githubusercontent.com"
  client_id_list  = ["sts.amazonaws.com"]
  thumbprint_list = ["ab9d0263244dd0326eb67015705a667e79cfe998"]
}

resource "aws_iam_role" "github_deploy" {
  name = local.names.deploy_role
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = aws_iam_openid_connect_provider.github.arn }
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = var.github_oidc_subject
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "github_deploy" {
  name = "ecr-push-and-model-assets"
  role = aws_iam_role.github_deploy.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "ecr:GetAuthorizationToken", Resource = "*" },
      {
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart",
          "ecr:CompleteLayerUpload", "ecr:PutImage", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer",
        ]
        Resource = [for repo in local.ecr_repos : aws_ecr_repository.app[repo].arn]
      },
      { Effect = "Allow", Action = "s3:GetObject", Resource = "${aws_s3_bucket.media.arn}/${var.model_assets_key}" },
    ]
  })
}
