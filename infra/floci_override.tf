# Local Floci AWS emulator provider overrides.
# OpenTofu/Terraform merges *_override.tf automatically for local Floci deployments;
# real AWS production deploys omit floci_override.tf + floci.auto.tfvars with zero edits to providers.tf.

provider "aws" {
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
