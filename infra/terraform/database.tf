# Aurora PostgreSQL Serverless v2 for the case workflow database.
# The app connects with DEEPTRACE_DATABASE_URL (see docs/deployment/aws-services.md).

resource "aws_db_subnet_group" "db" {
  name        = local.names.db_subnet_group
  description = local.names.db_subnet_desc
  subnet_ids  = [for subnet in aws_subnet.db : subnet.id]
}

resource "aws_rds_cluster" "db" {
  cluster_identifier       = local.names.db_cluster
  engine                   = "aurora-postgresql"
  engine_mode              = "provisioned"
  engine_version           = var.db_engine_version
  engine_lifecycle_support = "open-source-rds-extended-support-disabled"
  database_name            = "deeptrace"
  master_username          = var.db_master_username
  master_password          = var.db_master_password

  db_subnet_group_name   = aws_db_subnet_group.db.name
  vpc_security_group_ids = [aws_security_group.db.id]

  storage_encrypted        = true
  backup_retention_period  = var.db_backup_retention_days
  copy_tags_to_snapshot    = true
  delete_automated_backups = true
  # PoC setting: deleting the stack drops the data without a final snapshot.
  skip_final_snapshot = true

  performance_insights_enabled          = true
  performance_insights_retention_period = 7
  database_insights_mode                = "standard"

  serverlessv2_scaling_configuration {
    min_capacity             = var.db_min_acu
    max_capacity             = var.db_max_acu
    seconds_until_auto_pause = var.db_min_acu == 0 ? var.db_auto_pause_seconds : null
  }

  lifecycle {
    # The password is set once at creation; rotate it in RDS, not here.
    ignore_changes = [master_password, availability_zones, preferred_backup_window, preferred_maintenance_window]
  }
}

resource "aws_rds_cluster_instance" "db" {
  identifier         = local.names.db_instance
  cluster_identifier = aws_rds_cluster.db.id
  instance_class     = "db.serverless"
  engine             = aws_rds_cluster.db.engine
  engine_version     = aws_rds_cluster.db.engine_version

  performance_insights_enabled          = true
  performance_insights_retention_period = 7

  lifecycle {
    ignore_changes = [availability_zone, preferred_backup_window, preferred_maintenance_window]
  }
}
