output "vpc_id" {
  value = module.network.vpc_id
}

output "rds_endpoint" {
  value = "${module.rds.address}:${module.rds.port}"
}

output "rds_address" {
  value = module.rds.address
}

output "rds_port" {
  value = module.rds.port
}

output "rds_db_name" {
  value = module.rds.db_name
}

output "redis_endpoint" {
  value = "${module.elasticache.address}:${module.elasticache.port}"
}

output "cognito_user_pool_id" {
  value = module.cognito.user_pool_id
}

output "cognito_client_id" {
  value = module.cognito.client_id
}

output "ecs_cluster_name" {
  value = module.ecs.cluster_name
}

output "ecs_worker_service_name" {
  value = module.ecs.worker_live_service_name
}

output "console_url" {
  value = "http://localhost:8080"
}

output "jaeger_url" {
  value = "http://localhost:16686"
}
