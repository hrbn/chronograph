variable "project_name" {
  type = string
}

variable "callback_url" {
  type = string
}

variable "logout_url" {
  type = string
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

  explicit_auth_flows = [
    "ALLOW_USER_PASSWORD_AUTH",
    "ALLOW_REFRESH_TOKEN_AUTH",
    "ALLOW_ADMIN_USER_PASSWORD_AUTH",
  ]
}

output "user_pool_id" {
  value = aws_cognito_user_pool.console.id
}

output "client_id" {
  value = aws_cognito_user_pool_client.console_spa.id
}
