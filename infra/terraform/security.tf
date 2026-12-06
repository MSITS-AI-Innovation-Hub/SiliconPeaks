data "aws_ec2_managed_prefix_list" "cloudfront_origin" {
  name = "com.amazonaws.global.cloudfront.origin-facing"
}

# SSH from approved addresses only. Prefer SSM Session Manager and leave the lists empty.
resource "aws_security_group" "ssh" {
  name        = local.names.ssh_sg
  description = local.names.ssh_sg_desc
  vpc_id      = aws_vpc.main.id

  dynamic "ingress" {
    for_each = length(var.ssh_ipv4_cidrs) + length(var.ssh_ipv6_cidrs) > 0 ? [1] : []
    content {
      protocol         = "tcp"
      from_port        = 22
      to_port          = 22
      cidr_blocks      = var.ssh_ipv4_cidrs
      ipv6_cidr_blocks = var.ssh_ipv6_cidrs
    }
  }

  egress {
    protocol    = "-1"
    from_port   = 0
    to_port     = 0
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# The frontend (3000) and API (8000) are reachable only from CloudFront.
resource "aws_security_group" "cloudfront_origin" {
  name        = local.names.origin_sg
  description = local.names.origin_sg_desc
  vpc_id      = aws_vpc.main.id

  ingress {
    protocol        = "tcp"
    from_port       = 3000
    to_port         = 8000
    prefix_list_ids = [data.aws_ec2_managed_prefix_list.cloudfront_origin.id]
  }

  egress {
    protocol    = "-1"
    from_port   = 0
    to_port     = 0
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# A pair of groups: the host carries app_to_db, and the database admits only that group.
resource "aws_security_group" "app_to_db" {
  name        = local.names.app_db_sg
  description = local.names.app_db_sg_desc
  vpc_id      = aws_vpc.main.id
}

resource "aws_security_group" "db" {
  name        = local.names.db_sg
  description = local.names.db_sg_desc
  vpc_id      = aws_vpc.main.id
}

resource "aws_vpc_security_group_egress_rule" "app_to_db" {
  security_group_id            = aws_security_group.app_to_db.id
  description                  = local.names.app_db_rule_desc
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.db.id
}

resource "aws_vpc_security_group_ingress_rule" "db_from_app" {
  security_group_id            = aws_security_group.db.id
  description                  = local.names.db_rule_desc
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  referenced_security_group_id = aws_security_group.app_to_db.id
}
