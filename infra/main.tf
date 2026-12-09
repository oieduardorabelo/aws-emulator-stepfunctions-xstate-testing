terraform {
  required_version = ">= 1.6"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.80"
    }
  }
}

provider "aws" {}

variable "name_prefix" {
  type        = string
  description = "Unique resource name prefix for isolated deployments"
  default     = "order-saga"
}

variable "validate_order_zip" {
  type        = string
  description = "Path to bundled validate-order Lambda deployment zip"
  default     = "../.cache/dist/validate-order.zip"
}

variable "process_refund_zip" {
  type        = string
  description = "Path to bundled process-refund Lambda deployment zip"
  default     = "../.cache/dist/process-refund.zip"
}

resource "aws_dynamodb_table" "orders" {
  name         = "orders-${var.name_prefix}"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "orderId"

  attribute {
    name = "orderId"
    type = "S"
  }
}

resource "aws_sqs_queue" "payment" {
  name = "payment-${var.name_prefix}"
}

resource "aws_sqs_queue" "inventory" {
  name = "inventory-${var.name_prefix}"
}

resource "aws_sqs_queue" "refund" {
  name = "refund-${var.name_prefix}"
}

data "aws_iam_policy_document" "lambda_assume_role" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "sfn_assume_role" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["states.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "lambda_validate" {
  name               = "lambda-validate-role-${var.name_prefix}"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume_role.json
}

resource "aws_iam_role" "lambda_refund" {
  name               = "lambda-refund-role-${var.name_prefix}"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume_role.json
}

resource "aws_iam_role_policy" "refund_worker" {
  name = "RefundWorkerPermissions"
  role = aws_iam_role.lambda_refund.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
        Resource = aws_sqs_queue.refund.arn
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:UpdateItem"]
        Resource = aws_dynamodb_table.orders.arn
      },
      {
        Effect   = "Allow"
        Action   = ["states:SendTaskSuccess", "states:SendTaskFailure"]
        Resource = "*"
      }
    ]
  })
}

resource "aws_lambda_function" "validate_order" {
  function_name    = "validate-order-${var.name_prefix}"
  role             = aws_iam_role.lambda_validate.arn
  runtime          = "nodejs22.x"
  handler          = "index.handler"
  filename         = var.validate_order_zip
  source_code_hash = filebase64sha256(var.validate_order_zip)
}

resource "aws_lambda_function" "process_refund" {
  function_name    = "process-refund-${var.name_prefix}"
  role             = aws_iam_role.lambda_refund.arn
  runtime          = "nodejs22.x"
  handler          = "index.handler"
  filename         = var.process_refund_zip
  source_code_hash = filebase64sha256(var.process_refund_zip)

  environment {
    variables = {
      ORDERS_TABLE_NAME = aws_dynamodb_table.orders.name
    }
  }

  depends_on = [aws_iam_role_policy.refund_worker]
}

resource "aws_lambda_event_source_mapping" "refund_worker" {
  event_source_arn        = aws_sqs_queue.refund.arn
  function_name           = aws_lambda_function.process_refund.arn
  batch_size              = 5
  function_response_types = ["ReportBatchItemFailures"]
}

resource "aws_iam_role" "sfn_order" {
  name               = "sfn-order-role-${var.name_prefix}"
  assume_role_policy = data.aws_iam_policy_document.sfn_assume_role.json
}

resource "aws_iam_role_policy" "sfn_order" {
  name = "OrderWorkflowPermissions"
  role = aws_iam_role.sfn_order.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = aws_lambda_function.validate_order.arn
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem", "dynamodb:UpdateItem"]
        Resource = aws_dynamodb_table.orders.arn
      },
      {
        Effect   = "Allow"
        Action   = ["sqs:SendMessage"]
        Resource = [
          aws_sqs_queue.payment.arn,
          aws_sqs_queue.inventory.arn,
          aws_sqs_queue.refund.arn
        ]
      }
    ]
  })
}

resource "aws_sfn_state_machine" "order_workflow" {
  name     = "order-workflow-${var.name_prefix}"
  role_arn = aws_iam_role.sfn_order.arn
  type     = "STANDARD"

  definition = templatefile("${path.module}/../src/order_workflow.asl.json", {
    VALIDATE_ORDER_FN_ARN = aws_lambda_function.validate_order.arn
    ORDERS_TABLE_NAME     = aws_dynamodb_table.orders.name
    PAYMENT_QUEUE_URL     = aws_sqs_queue.payment.url
    INVENTORY_QUEUE_URL   = aws_sqs_queue.inventory.url
    REFUND_QUEUE_URL      = aws_sqs_queue.refund.url
  })

  depends_on = [aws_iam_role_policy.sfn_order]
}

output "table_name" {
  value = aws_dynamodb_table.orders.name
}

output "payment_queue_url" {
  value = aws_sqs_queue.payment.url
}

output "inventory_queue_url" {
  value = aws_sqs_queue.inventory.url
}

output "refund_queue_url" {
  value = aws_sqs_queue.refund.url
}

output "process_refund_fn_name" {
  value = aws_lambda_function.process_refund.function_name
}

output "state_machine_arn" {
  value = aws_sfn_state_machine.order_workflow.arn
}
