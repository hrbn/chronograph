module "network" {
  source       = "./modules/network"
  project_name = var.project_name
}

module "rds" {
  source             = "./modules/rds"
  project_name       = var.project_name
  db_master_password = var.db_master_password
  subnet_ids         = module.network.subnet_ids
  security_group_id  = module.network.security_group_id
}

module "elasticache" {
  source            = "./modules/elasticache"
  project_name      = var.project_name
  security_group_id = module.network.security_group_id
}

module "cognito" {
  source               = "./modules/cognito"
  project_name         = var.project_name
  aws_region           = var.aws_region
  callback_url         = "${trimsuffix(var.public_origin, "/")}/v1/auth/callback"
  logout_url           = "${trimsuffix(var.public_origin, "/")}/"
  enable_password_auth = var.use_floci
  domain_prefix        = var.use_floci ? "" : var.cognito_domain_prefix
}

module "ecs" {
  source                        = "./modules/ecs"
  project_name                  = var.project_name
  aws_region                    = var.aws_region
  use_floci                     = var.use_floci
  aws_access_key                = var.aws_access_key
  aws_secret_key                = var.aws_secret_key
  deploy_services               = var.deploy_services
  control_plane_image           = var.control_plane_image
  worker_image                  = var.worker_image
  jaeger_image                  = var.jaeger_image
  rds_address                   = var.rds_host_override != "" ? var.rds_host_override : module.rds.address
  rds_port                      = var.rds_host_override != "" ? 5432 : module.rds.port
  rds_db_name                   = module.rds.db_name
  db_api_password               = var.db_api_password
  db_system_password            = var.db_system_password
  redis_address                 = var.redis_host_override != "" ? var.redis_host_override : module.elasticache.address
  redis_port                    = var.redis_host_override != "" ? 6379 : module.elasticache.port
  cognito_user_pool_id          = module.cognito.user_pool_id
  cognito_client_id             = module.cognito.client_id
  cognito_hosted_ui_base_url    = module.cognito.hosted_ui_base_url
  floci_external_endpoint       = var.floci_external_endpoint
  floci_internal_endpoint       = var.floci_internal_endpoint
  public_origin                 = var.public_origin
  webauthn_rp_id                = var.webauthn_rp_id
  control_plane_internal_url    = var.control_plane_internal_url
  jaeger_otlp_internal_endpoint = var.jaeger_otlp_internal_endpoint
  jaeger_ui_url                 = var.jaeger_ui_url
  oidc_issuer_external          = var.oidc_issuer_external
  oidc_jwks_internal_url        = var.oidc_jwks_internal_url
  oidc_authorize_url            = var.oidc_authorize_url
  oidc_token_internal_url       = var.oidc_token_internal_url
  oidc_client_id                = var.oidc_client_id
  oidc_client_secret            = var.oidc_client_secret
  oidc_provider_name            = var.oidc_provider_name
  jwt_active_key_pem            = var.jwt_active_key_pem
  session_secret                = var.session_secret
  worker_queue_name             = var.worker_queue_name
  worker_build_id               = var.worker_build_id
  worker_live_client_id         = var.worker_live_client_id
  worker_live_client_secret     = var.worker_live_client_secret
  worker_shadow_client_id       = var.worker_shadow_client_id
  worker_shadow_client_secret   = var.worker_shadow_client_secret
  enable_demo_mode              = var.enable_demo_mode
  enable_demo_chaos             = var.enable_demo_chaos
}
