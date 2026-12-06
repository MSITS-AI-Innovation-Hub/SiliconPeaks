# The single application host. Docker, the Compose stack, and the update timer are
# installed by following infra/ec2/README.md after this host exists.

resource "aws_instance" "app" {
  ami                  = var.ami_id
  instance_type        = var.instance_type
  subnet_id            = aws_subnet.public.id
  iam_instance_profile = aws_iam_instance_profile.app.name
  key_name             = var.key_name
  ebs_optimized        = true

  vpc_security_group_ids = [
    aws_security_group.ssh.id,
    aws_security_group.cloudfront_origin.id,
    aws_security_group.app_to_db.id,
  ]

  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 2 # containers on the host need to reach instance metadata
  }

  root_block_device {
    volume_type = "gp3"
    volume_size = var.root_volume_gb
  }

  tags = { Name = local.names.instance }

  lifecycle {
    ignore_changes = [ami, associate_public_ip_address]
  }
}

resource "aws_eip" "app" {
  domain   = "vpc"
  instance = aws_instance.app.id
}

resource "aws_ecr_repository" "app" {
  for_each = local.ecr_repos

  name                 = "${var.project}-${each.key}"
  image_tag_mutability = "MUTABLE"
}

resource "aws_ecr_lifecycle_policy" "app" {
  for_each = local.ecr_repos

  repository = aws_ecr_repository.app[each.key].name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "keep last 10"
      selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 10 }
      action       = { type = "expire" }
    }]
  })
}
