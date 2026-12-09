import { existsSync, mkdirSync, readFileSync } from "node:fs";
import https from "node:https";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CreateTableCommand, DynamoDBClient, waitUntilTableExists } from "@aws-sdk/client-dynamodb";
import { CreateRoleCommand, IAMClient, PutRolePolicyCommand } from "@aws-sdk/client-iam";
import {
  CreateEventSourceMappingCommand,
  CreateFunctionCommand,
  GetEventSourceMappingCommand,
  LambdaClient,
  waitUntilFunctionActiveV2,
} from "@aws-sdk/client-lambda";
import { CreateStateMachineCommand, SFNClient } from "@aws-sdk/client-sfn";
import { CreateQueueCommand, GetQueueAttributesCommand, SQSClient } from "@aws-sdk/client-sqs";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { zipSync } from "fflate";

const ROOT_DIR = resolve(import.meta.dir, "../..");
const DOCKER_DIR = join(ROOT_DIR, "docker");
const ASL_PATH = join(ROOT_DIR, "src", "order_workflow.asl.json");
const VALIDATE_HANDLER_PATH = join(ROOT_DIR, "src", "handlers", "validate-order.ts");
const REFUND_HANDLER_PATH = join(ROOT_DIR, "src", "handlers", "process-refund.ts");

const PORT = Number.parseInt(process.env["AWS_EMULATOR_PORT"] ?? "9297", 10);
const ENDPOINT = `https://127.0.0.1:${PORT}`;
const EMULATOR_ROOT = join(homedir(), ".aws", "emulator");
const CA_PATH = join(EMULATOR_ROOT, String(PORT), "ca.pem");
const CREDS_PATH = join(EMULATOR_ROOT, String(PORT), "emulator_credentials");
const IMAGE_NAME = "aws-emulator:latest";
const CONTAINER_NAME = `aws-emulator-${PORT}`;

export interface EmulatorClients {
  readonly iam: IAMClient;
  readonly dynamodb: DynamoDBClient;
  readonly sqs: SQSClient;
  readonly sfn: SFNClient;
  readonly lambda: LambdaClient;
}

export interface ProvisionedWorkflow {
  readonly tableName: string;
  readonly paymentQueueUrl: string;
  readonly inventoryQueueUrl: string;
  readonly refundQueueUrl: string;
  readonly processRefundFnName: string;
  readonly stateMachineArn: string;
}

async function isEmulatorHealthy(): Promise<boolean> {
  if (!existsSync(CA_PATH) || !existsSync(CREDS_PATH)) return false;
  const ca = readFileSync(CA_PATH, "utf-8");
  return new Promise((res) => {
    const req = https.get(`${ENDPOINT}/__admin/health`, { ca, timeout: 1500 }, (resp) => {
      resp.resume();
      res(resp.statusCode === 200);
    });
    req.on("error", () => res(false));
    req.on("timeout", () => {
      req.destroy();
      res(false);
    });
  });
}

function runDocker(args: readonly string[]): string {
  const proc = Bun.spawnSync(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`docker ${args[0]} failed:\n${new TextDecoder().decode(proc.stderr)}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

export async function ensureEmulatorRunning(): Promise<void> {
  if (await isEmulatorHealthy()) return;

  runDocker(["info"]);
  const hasImage = Bun.spawnSync(["docker", "image", "inspect", IMAGE_NAME], {
    stdout: "ignore",
    stderr: "ignore",
  }).exitCode === 0;
  if (!hasImage) {
    const rpmArch = process.arch === "arm64" ? "aarch64" : "x86_64";
    runDocker(["build", "--build-arg", `RPM_ARCH=${rpmArch}`, "-t", IMAGE_NAME, DOCKER_DIR]);
  }

  mkdirSync(EMULATOR_ROOT, { recursive: true });
  if (runDocker(["ps", "-aq", "-f", `name=^/${CONTAINER_NAME}$`])) {
    runDocker(["rm", "-f", CONTAINER_NAME]);
  }

  const uidArgs =
    process.platform === "linux" && process.getuid && process.getgid
      ? ["--user", `${process.getuid()}:${process.getgid()}`]
      : [];

  runDocker([
    "run", "-d", "--rm", "--name", CONTAINER_NAME, ...uidArgs,
    "--memory=2g", "--memory-swap=2g", "-p", `127.0.0.1:${PORT}:${PORT}`,
    "-e", `HOME=${homedir()}`, "-v", `${EMULATOR_ROOT}:${EMULATOR_ROOT}`,
    IMAGE_NAME, "-p", String(PORT), "--telemetry", process.env["EMULATOR_TELEMETRY"] ?? "off",
  ]);

  for (let i = 0; i < 30; i++) {
    if (await isEmulatorHealthy()) return;
    await Bun.sleep(1000);
  }
  throw new Error(`Timed out waiting for AWS Emulator at ${ENDPOINT}/__admin/health`);
}

function readCredentials() {
  const text = readFileSync(CREDS_PATH, "utf-8");
  const accessKeyId = /^\s*aws_access_key_id\s*=\s*(.+)\s*$/m.exec(text)?.[1]?.trim();
  const secretAccessKey = /^\s*aws_secret_access_key\s*=\s*(.+)\s*$/m.exec(text)?.[1]?.trim();
  const sessionToken = /^\s*aws_session_token\s*=\s*(.+)\s*$/m.exec(text)?.[1]?.trim();
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(`Invalid credentials in ${CREDS_PATH}`);
  }
  return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
}

export async function createEmulatorClients(): Promise<EmulatorClients> {
  await ensureEmulatorRunning();
  const config = {
    endpoint: ENDPOINT,
    region: process.env["AWS_REGION"] ?? "us-east-1",
    credentials: readCredentials(),
    requestHandler: new NodeHttpHandler({
      httpsAgent: new https.Agent({ ca: readFileSync(CA_PATH, "utf-8") }),
    }),
    disableHostPrefix: true,
  };
  return {
    iam: new IAMClient(config),
    dynamodb: new DynamoDBClient(config),
    sqs: new SQSClient(config),
    sfn: new SFNClient(config),
    lambda: new LambdaClient(config),
  };
}

async function createServiceRole(iam: IAMClient, roleName: string, servicePrincipal: string): Promise<string> {
  const resp = await iam.send(
    new CreateRoleCommand({
      RoleName: roleName,
      AssumeRolePolicyDocument: JSON.stringify({
        Version: "2012-10-17",
        Statement: [{ Effect: "Allow", Principal: { Service: servicePrincipal }, Action: "sts:AssumeRole" }],
      }),
    }),
  );
  if (!resp.Role?.Arn) throw new Error(`CreateRole ${roleName} returned no Arn`);
  return resp.Role.Arn;
}

async function bundleLambdaZip(entrypoint: string): Promise<Uint8Array> {
  const bundle = await Bun.build({
    entrypoints: [entrypoint],
    target: "node",
    format: "esm",
    external: ["@aws-sdk/*"],
  });
  const jsBytes = new TextEncoder().encode(await bundle.outputs[0]!.text());
  return zipSync({ "index.mjs": jsBytes });
}

async function waitForEventSourceEnabled(lambda: LambdaClient, uuid: string): Promise<void> {
  for (let i = 0; i < 30; i++) {
    const mapping = await lambda.send(new GetEventSourceMappingCommand({ UUID: uuid }));
    if (mapping.State === "Enabled") return;
    await Bun.sleep(400);
  }
  throw new Error(`Timed out waiting for event source mapping ${uuid} to become Enabled`);
}

export async function provisionOrderWorkflow(clients: EmulatorClients): Promise<ProvisionedWorkflow> {
  const runId = crypto.randomUUID().slice(0, 8);
  const tableName = `orders-${runId}`;
  const sfnRoleName = `sfn-order-role-${runId}`;
  const refundWorkerRoleName = `lambda-refund-role-${runId}`;
  const validateFnName = `validate-order-${runId}`;
  const refundFnName = `process-refund-${runId}`;

  const [validateZip, refundZip, tableResp, payQ, invQ, refQ, lambdaRoleArn, refundRoleArn, sfnRoleArn] =
    await Promise.all([
      bundleLambdaZip(VALIDATE_HANDLER_PATH),
      bundleLambdaZip(REFUND_HANDLER_PATH),
      clients.dynamodb.send(
        new CreateTableCommand({
          TableName: tableName,
          AttributeDefinitions: [{ AttributeName: "orderId", AttributeType: "S" }],
          KeySchema: [{ AttributeName: "orderId", KeyType: "HASH" }],
          BillingMode: "PAY_PER_REQUEST",
        }),
      ),
      clients.sqs.send(new CreateQueueCommand({ QueueName: `payment-${runId}` })),
      clients.sqs.send(new CreateQueueCommand({ QueueName: `inventory-${runId}` })),
      clients.sqs.send(new CreateQueueCommand({ QueueName: `refund-${runId}` })),
      createServiceRole(clients.iam, `lambda-validate-role-${runId}`, "lambda.amazonaws.com"),
      createServiceRole(clients.iam, refundWorkerRoleName, "lambda.amazonaws.com"),
      createServiceRole(clients.iam, sfnRoleName, "states.amazonaws.com"),
    ]);

  await waitUntilTableExists({ client: clients.dynamodb, maxWaitTime: 30 }, { TableName: tableName });

  const queueUrls = [payQ.QueueUrl!, invQ.QueueUrl!, refQ.QueueUrl!];
  const queueArns = await Promise.all(
    queueUrls.map(async (QueueUrl) => {
      const a = await clients.sqs.send(new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ["QueueArn"] }));
      return a.Attributes!["QueueArn"]!;
    }),
  );
  const refundQueueArn = queueArns[2]!;
  const tableArn = tableResp.TableDescription!.TableArn!;

  await clients.iam.send(
    new PutRolePolicyCommand({
      RoleName: refundWorkerRoleName,
      PolicyName: "RefundWorkerPermissions",
      PolicyDocument: JSON.stringify({
        Version: "2012-10-17",
        Statement: [
          {
            Effect: "Allow",
            Action: ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"],
            Resource: refundQueueArn,
          },
          { Effect: "Allow", Action: ["dynamodb:UpdateItem"], Resource: tableArn },
          { Effect: "Allow", Action: ["states:SendTaskSuccess", "states:SendTaskFailure"], Resource: "*" },
        ],
      }),
    }),
  );

  const [validateFnResp] = await Promise.all([
    clients.lambda.send(
      new CreateFunctionCommand({
        FunctionName: validateFnName,
        Runtime: "nodejs22.x",
        Role: lambdaRoleArn,
        Handler: "index.handler",
        Code: { ZipFile: validateZip },
      }),
    ),
    clients.lambda.send(
      new CreateFunctionCommand({
        FunctionName: refundFnName,
        Runtime: "nodejs22.x",
        Role: refundRoleArn,
        Handler: "index.handler",
        Code: { ZipFile: refundZip },
        Environment: { Variables: { ORDERS_TABLE_NAME: tableName } },
      }),
    ),
  ]);

  await Promise.all([
    waitUntilFunctionActiveV2({ client: clients.lambda, maxWaitTime: 30 }, { FunctionName: validateFnName }),
    waitUntilFunctionActiveV2({ client: clients.lambda, maxWaitTime: 30 }, { FunctionName: refundFnName }),
  ]);

  const esm = await clients.lambda.send(
    new CreateEventSourceMappingCommand({
      FunctionName: refundFnName,
      EventSourceArn: refundQueueArn,
      BatchSize: 5,
      FunctionResponseTypes: ["ReportBatchItemFailures"],
    }),
  );
  await waitForEventSourceEnabled(clients.lambda, esm.UUID!);

  await clients.iam.send(
    new PutRolePolicyCommand({
      RoleName: sfnRoleName,
      PolicyName: "OrderWorkflowPermissions",
      PolicyDocument: JSON.stringify({
        Version: "2012-10-17",
        Statement: [
          { Effect: "Allow", Action: ["lambda:InvokeFunction"], Resource: validateFnResp.FunctionArn! },
          { Effect: "Allow", Action: ["dynamodb:PutItem", "dynamodb:UpdateItem"], Resource: tableArn },
          { Effect: "Allow", Action: ["sqs:SendMessage"], Resource: queueArns },
        ],
      }),
    }),
  );

  const definition = readFileSync(ASL_PATH, "utf-8")
    .replaceAll("${VALIDATE_ORDER_FN_ARN}", validateFnResp.FunctionArn!)
    .replaceAll("${ORDERS_TABLE_NAME}", tableName)
    .replaceAll("${PAYMENT_QUEUE_URL}", payQ.QueueUrl!)
    .replaceAll("${INVENTORY_QUEUE_URL}", invQ.QueueUrl!)
    .replaceAll("${REFUND_QUEUE_URL}", refQ.QueueUrl!);

  const sm = await clients.sfn.send(
    new CreateStateMachineCommand({
      name: `order-workflow-${runId}`,
      definition,
      roleArn: sfnRoleArn,
      type: "STANDARD",
    }),
  );

  return {
    tableName,
    paymentQueueUrl: payQ.QueueUrl!,
    inventoryQueueUrl: invQ.QueueUrl!,
    refundQueueUrl: refQ.QueueUrl!,
    processRefundFnName: refundFnName,
    stateMachineArn: sm.stateMachineArn!,
  };
}
