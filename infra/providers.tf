terraform {
  required_version = ">= 1.8.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.80"
    }
  }
}

provider "aws" {
  region     = var.aws_region
  access_key = var.use_floci ? var.aws_access_key : null
  secret_key = var.use_floci ? var.aws_secret_key : null

  skip_credentials_validation = var.use_floci
  skip_metadata_api_check     = var.use_floci
  skip_requesting_account_id  = var.use_floci
  s3_use_path_style           = var.use_floci

  endpoints {
    rds         = var.use_floci ? var.floci_endpoint : null
    elasticache = var.use_floci ? var.floci_endpoint : null
    ecs         = var.use_floci ? var.floci_endpoint : null
    cognitoidp  = var.use_floci ? var.floci_endpoint : null
    iam         = var.use_floci ? var.floci_endpoint : null
    ec2         = var.use_floci ? var.floci_endpoint : null
    logs        = var.use_floci ? var.floci_endpoint : null
    cloudwatch  = var.use_floci ? var.floci_endpoint : null
    sts         = var.use_floci ? var.floci_endpoint : null
    s3          = var.use_floci ? var.floci_endpoint : null
  }
}
