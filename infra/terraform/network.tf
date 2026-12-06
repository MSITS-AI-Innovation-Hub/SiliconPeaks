# One VPC: a public subnet for the host, private subnets for Aurora. No NAT gateway;
# the database subnets have no route to the internet.

resource "aws_vpc" "main" {
  cidr_block           = var.vpc_cidr
  enable_dns_hostnames = true
  enable_dns_support   = true

  tags = { Name = local.names.vpc }
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id
}

resource "aws_subnet" "public" {
  vpc_id            = aws_vpc.main.id
  cidr_block        = var.public_subnet.cidr
  availability_zone = var.public_subnet.az

  tags = { Name = coalesce(var.public_subnet.name, local.names.public_subnet) }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main.id
  }
}

resource "aws_route_table_association" "public" {
  subnet_id      = aws_subnet.public.id
  route_table_id = aws_route_table.public.id
}

resource "aws_subnet" "db" {
  for_each = var.db_subnets

  vpc_id            = aws_vpc.main.id
  cidr_block        = each.value.cidr
  availability_zone = each.value.az

  tags = { Name = coalesce(each.value.name, "${var.project}-db-${each.key}") }
}

resource "aws_route_table" "db" {
  vpc_id = aws_vpc.main.id

  tags = { Name = local.names.db_route_table }
}

resource "aws_route_table_association" "db" {
  for_each = var.db_subnets

  subnet_id      = aws_subnet.db[each.key].id
  route_table_id = aws_route_table.db.id
}
