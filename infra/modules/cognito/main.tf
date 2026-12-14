variable "project_name" {
  type = string
}

variable "aws_region" {
  type = string
}

variable "callback_url" {
  type = string
}

variable "logout_url" {
  type = string
}

variable "enable_password_auth" {
  type    = bool
  default = false
}

variable "domain_prefix" {
  description = "Optional Cognito Hosted UI domain prefix for real AWS OAuth2 authorize/token endpoints."
  type        = string
  default     = ""
}

resource "aws_cognito_user_pool" "console" {
  name = "${var.project_name}-users"

  password_policy {
    minimum_length    = 8
    require_lowercase = true
    require_numbers   = true
    require_symbols   = false
    require_uppercase = true
  }
}

resource "aws_cognito_user_pool_domain" "console" {
  count        = var.domain_prefix != "" ? 1 : 0
  domain       = var.domain_prefix
  user_pool_id = aws_cognito_user_pool.console.id
}

resource "aws_cognito_user_pool_client" "console_spa" {
  name         = "${var.project_name}-console-client"
  user_pool_id = aws_cognito_user_pool.console.id

  generate_secret                      = false
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid", "email", "profile"]
  supported_identity_providers         = ["COGNITO"]
  callback_urls                        = [var.callback_url]
  logout_urls                          = [var.logout_url]

  explicit_auth_flows = var.enable_password_auth ? [
    "ALLOW_USER_PASSWORD_AUTH",
    "ALLOW_REFRESH_TOKEN_AUTH",
    "ALLOW_ADMIN_USER_PASSWORD_AUTH",
  ] : [
    "ALLOW_REFRESH_TOKEN_AUTH",
  ]
}

output "user_pool_id" {
  value = aws_cognito_user_pool.console.id
}

output "client_id" {
  value = aws_cognito_user_pool_client.console_spa.id
}

output "hosted_ui_base_url" {
  value = (
    var.domain_prefix != ""
    ? "https://${aws_cognito_user_pool_domain.console[0].domain}.auth.${var.aws_region}.amazoncognito.com"
    : ""
  )
}
