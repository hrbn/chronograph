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
  source       = "./modules/cognito"
  project_name = var.project_name
  callback_url = "http://localhost:8080/v1/auth/callback"
  logout_url   = "http://localhost:8080/"
}

module "ecs" {
  source                        = "./modules/ecs"
  project_name                  = var.project_name
  aws_region                    = var.aws_region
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
  floci_external_endpoint       = var.floci_external_endpoint
  floci_internal_endpoint       = var.floci_internal_endpoint
  control_plane_internal_url    = var.control_plane_internal_url
  jaeger_otlp_internal_endpoint = var.jaeger_otlp_internal_endpoint
  jwt_active_key_pem            = var.jwt_active_key_pem
  session_secret                = var.session_secret
  enable_demo_mode              = var.enable_demo_mode
  enable_demo_chaos             = var.enable_demo_chaos
}
