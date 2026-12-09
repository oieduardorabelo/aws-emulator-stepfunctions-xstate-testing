import { existsSync, mkdirSync, readFileSync } from "node:fs";
import https from "node:https";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CreateTableCommand, DynamoDBClient, waitUntilTableExists } from "@aws-sdk/client-dynamodb";
import { CreateRoleCommand, IAMClient, PutRolePolicyCommand } from "@aws-sdk/client-iam";
import {
  CreateFunctionCommand,
  LambdaClient,
  waitUntilFunctionActiveV2,
} from "@aws-sdk/client-lambda";
import { CreateStateMachineCommand, SFNClient } from "@aws-sdk/client-sfn";
import { CreateQueueCommand, GetQueueAttributesCommand, SQSClient } from "@aws-sdk/client-sqs";
import { NodeHttpHandler } from "@smithy/node-http-handler";

const ROOT_DIR = resolve(import.meta.dir, "../..");
const DOCKER_DIR = join(ROOT_DIR, "docker");
const ASL_PATH = join(ROOT_DIR, "src", "order_workflow.asl.json");
const VALIDATE_ASL_PATH = join(ROOT_DIR, "src", "validate_order_workflow.asl.json");
const VALIDATE_HANDLER_PATH = join(ROOT_DIR, "src", "handlers", "validate-order.ts");

const PORT = Number.parseInt(process.env["AWS_EMULATOR_PORT"] ?? "9297", 10);
const ENDPOINT = `https://127.0.0.1:${PORT}`;
const EMULATOR_ROOT = join(homedir(), ".aws", "emulator");
const EMULATOR_STATE_DIR = join(EMULATOR_ROOT, String(PORT));
const CA_PATH = join(EMULATOR_STATE_DIR, "ca.pem");
const CREDS_PATH = join(EMULATOR_STATE_DIR, "emulator_credentials");
const IMAGE_NAME = "aws-emulator:latest";
const CONTAINER_NAME = `aws-emulator-${PORT}`;

export interface EmulatorClients {
  readonly endpoint: string;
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
  readonly stateMachineArn: string;
}

async function isEmulatorHealthy(): Promise<boolean> {
  if (!existsSync(CA_PATH) || !existsSync(CREDS_PATH)) {
    return false;
  }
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
    const stderr = new TextDecoder().decode(proc.stderr);
    throw new Error(`docker ${args.join(" ")} failed:\n${stderr}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

export async function ensureEmulatorRunning(): Promise<void> {
  if (await isEmulatorHealthy()) {
    return;
  }

  runDocker(["info"]);

  const imageCheck = Bun.spawnSync(["docker", "image", "inspect", IMAGE_NAME], {
    stdout: "ignore",
    stderr: "ignore",
  });
  if (imageCheck.exitCode !== 0) {
    const rpmArch = process.arch === "arm64" ? "aarch64" : "x86_64";
    runDocker(["build", "--build-arg", `RPM_ARCH=${rpmArch}`, "-t", IMAGE_NAME, DOCKER_DIR]);
  }

  mkdirSync(EMULATOR_ROOT, { recursive: true });
  const existingId = runDocker(["ps", "-aq", "-f", `name=^/${CONTAINER_NAME}$`]);
  if (existingId) {
    runDocker(["rm", "-f", CONTAINER_NAME]);
  }

  const home = homedir();
  const linuxUidArgs =
    process.platform === "linux" && process.getuid && process.getgid
      ? ["--user", `${process.getuid()}:${process.getgid()}`]
      : [];

  runDocker([
    "run",
    "-d",
    "--rm",
    "--name",
    CONTAINER_NAME,
    ...linuxUidArgs,
    "--memory=2g",
    "--memory-swap=2g",
    "-p",
    `127.0.0.1:${PORT}:${PORT}`,
    "-e",
    `HOME=${home}`,
    "-v",
    `${EMULATOR_ROOT}:${EMULATOR_ROOT}`,
    IMAGE_NAME,
    "-p",
    String(PORT),
    "--telemetry",
    process.env["EMULATOR_TELEMETRY"] ?? "off",
  ]);

  for (let i = 0; i < 30; i++) {
    if (await isEmulatorHealthy()) {
      return;
    }
    await Bun.sleep(1000);
  }

  const logsProc = Bun.spawnSync(["docker", "logs", CONTAINER_NAME], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const logs =
    new TextDecoder().decode(logsProc.stdout) + new TextDecoder().decode(logsProc.stderr);
  throw new Error(`Timed out waiting for AWS Emulator at ${ENDPOINT}/__admin/health\n${logs}`);
}

function readCredentials(): {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
} {
  const text = readFileSync(CREDS_PATH, "utf-8");
  const accessKeyId = /^\s*aws_access_key_id\s*=\s*(.+)\s*$/m.exec(text)?.[1]?.trim();
  const secretAccessKey = /^\s*aws_secret_access_key\s*=\s*(.+)\s*$/m.exec(text)?.[1]?.trim();
  const sessionToken = /^\s*aws_session_token\s*=\s*(.+)\s*$/m.exec(text)?.[1]?.trim();

  if (!accessKeyId || !secretAccessKey) {
    throw new Error(`Invalid AWS Emulator credentials in ${CREDS_PATH}`);
  }
  return {
    accessKeyId,
    secretAccessKey,
    ...(sessionToken ? { sessionToken } : {}),
  };
}

export async function createEmulatorClients(): Promise<EmulatorClients> {
  await ensureEmulatorRunning();

  const ca = readFileSync(CA_PATH, "utf-8");
  const config = {
    endpoint: ENDPOINT,
    region: process.env["AWS_REGION"] ?? "us-east-1",
    credentials: readCredentials(),
    requestHandler: new NodeHttpHandler({ httpsAgent: new https.Agent({ ca }) }),
    // Required by AWS Emulator so SDK calls like StartSyncExecution do not prepend host prefixes.
    disableHostPrefix: true,
  };

  return {
    endpoint: ENDPOINT,
    iam: new IAMClient(config),
    dynamodb: new DynamoDBClient(config),
    sqs: new SQSClient(config),
    sfn: new SFNClient(config),
    lambda: new LambdaClient(config),
  };
}

export async function provisionOrderWorkflow(
  clients: EmulatorClients,
  runId = crypto.randomUUID().slice(0, 8),
): Promise<ProvisionedWorkflow> {
  const tableName = `orders-${runId}`;
  const roleName = `sfn-order-role-${runId}`;

  const tableResp = await clients.dynamodb.send(
    new CreateTableCommand({
      TableName: tableName,
      AttributeDefinitions: [{ AttributeName: "orderId", AttributeType: "S" }],
      KeySchema: [{ AttributeName: "orderId", KeyType: "HASH" }],
      BillingMode: "PAY_PER_REQUEST",
    }),
  );
  await waitUntilTableExists({ client: clients.dynamodb, maxWaitTime: 30 }, { TableName: tableName });
  const tableArn = tableResp.TableDescription?.TableArn;
  if (!tableArn) {
    throw new Error("DynamoDB CreateTable returned no TableArn");
  }

  const [paymentQ, inventoryQ, refundQ] = await Promise.all([
    clients.sqs.send(new CreateQueueCommand({ QueueName: `payment-${runId}` })),
    clients.sqs.send(new CreateQueueCommand({ QueueName: `inventory-${runId}` })),
    clients.sqs.send(new CreateQueueCommand({ QueueName: `refund-${runId}` })),
  ]);

  if (!paymentQ.QueueUrl || !inventoryQ.QueueUrl || !refundQ.QueueUrl) {
    throw new Error("SQS CreateQueue returned an empty QueueUrl");
  }

  const queueArns = await Promise.all(
    [paymentQ.QueueUrl, inventoryQ.QueueUrl, refundQ.QueueUrl].map(async (queueUrl) => {
      const attrs = await clients.sqs.send(
        new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ["QueueArn"] }),
      );
      const arn = attrs.Attributes?.["QueueArn"];
      if (!arn) {
        throw new Error(`SQS GetQueueAttributes returned no QueueArn for ${queueUrl}`);
      }
      return arn;
    }),
  );

  const roleResp = await clients.iam.send(
    new CreateRoleCommand({
      RoleName: roleName,
      AssumeRolePolicyDocument: JSON.stringify({
        Version: "2012-10-17",
        Statement: [
          {
            Effect: "Allow",
            Principal: { Service: "states.amazonaws.com" },
            Action: "sts:AssumeRole",
          },
        ],
      }),
    }),
  );

  const roleArn = roleResp.Role?.Arn;
  if (!roleArn) {
    throw new Error("IAM CreateRole returned no Role.Arn");
  }

  await clients.iam.send(
    new PutRolePolicyCommand({
      RoleName: roleName,
      PolicyName: "OrderWorkflowPermissions",
      PolicyDocument: JSON.stringify({
        Version: "2012-10-17",
        Statement: [
          {
            Effect: "Allow",
            Action: ["dynamodb:PutItem", "dynamodb:UpdateItem"],
            Resource: tableArn,
          },
          {
            Effect: "Allow",
            Action: ["sqs:SendMessage"],
            Resource: queueArns,
          },
        ],
      }),
    }),
  );

  const definition = readFileSync(ASL_PATH, "utf-8")
    .replaceAll("${ORDERS_TABLE_NAME}", tableName)
    .replaceAll("${PAYMENT_QUEUE_URL}", paymentQ.QueueUrl)
    .replaceAll("${INVENTORY_QUEUE_URL}", inventoryQ.QueueUrl)
    .replaceAll("${REFUND_QUEUE_URL}", refundQ.QueueUrl);

  const smResp = await clients.sfn.send(
    new CreateStateMachineCommand({
      name: `order-workflow-${runId}`,
      definition,
      roleArn,
      type: "STANDARD",
    }),
  );

  if (!smResp.stateMachineArn) {
    throw new Error("SFN CreateStateMachine returned no stateMachineArn");
  }

  return {
    tableName,
    paymentQueueUrl: paymentQ.QueueUrl,
    inventoryQueueUrl: inventoryQ.QueueUrl,
    refundQueueUrl: refundQ.QueueUrl,
    stateMachineArn: smResp.stateMachineArn,
  };
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createSingleFileZip(filename: string, content: Uint8Array): Uint8Array {
  const nameBytes = new TextEncoder().encode(filename);
  const crc = crc32(content);
  const size = content.length;

  const lfh = new Uint8Array(30 + nameBytes.length);
  const lfhView = new DataView(lfh.buffer);
  lfhView.setUint32(0, 0x04034b50, true);
  lfhView.setUint16(4, 20, true);
  lfhView.setUint32(14, crc, true);
  lfhView.setUint32(18, size, true);
  lfhView.setUint32(22, size, true);
  lfhView.setUint16(26, nameBytes.length, true);
  lfh.set(nameBytes, 30);

  const cdh = new Uint8Array(46 + nameBytes.length);
  const cdhView = new DataView(cdh.buffer);
  cdhView.setUint32(0, 0x02014b50, true);
  cdhView.setUint16(4, 20, true);
  cdhView.setUint16(6, 20, true);
  cdhView.setUint32(16, crc, true);
  cdhView.setUint32(20, size, true);
  cdhView.setUint32(24, size, true);
  cdhView.setUint16(28, nameBytes.length, true);
  cdh.set(nameBytes, 46);

  const cdOffset = lfh.length + size;
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, 1, true);
  eocdView.setUint16(10, 1, true);
  eocdView.setUint32(12, cdh.length, true);
  eocdView.setUint32(16, cdOffset, true);

  const out = new Uint8Array(cdOffset + cdh.length + eocd.length);
  out.set(lfh, 0);
  out.set(content, lfh.length);
  out.set(cdh, cdOffset);
  out.set(eocd, cdOffset + cdh.length);
  return out;
}

async function bundleTypeScriptLambda(entryPath: string): Promise<Uint8Array> {
  const build = await Bun.build({
    entrypoints: [entryPath],
    target: "node",
    format: "esm",
  });
  if (!build.success || !build.outputs[0]) {
    throw new Error(`Failed to bundle ${entryPath}: ${JSON.stringify(build.logs)}`);
  }
  const jsText = await build.outputs[0].text();
  return createSingleFileZip("index.mjs", new TextEncoder().encode(jsText));
}

export async function provisionLambdaValidationWorkflow(
  clients: EmulatorClients,
  runId = crypto.randomUUID().slice(0, 8),
): Promise<{ readonly functionArn: string; readonly stateMachineArn: string }> {
  const lambdaRoleName = `lambda-validate-role-${runId}`;
  const sfnRoleName = `sfn-validate-role-${runId}`;
  const functionName = `validate-order-${runId}`;

  const [lambdaRoleResp, sfnRoleResp, zipBytes] = await Promise.all([
    clients.iam.send(
      new CreateRoleCommand({
        RoleName: lambdaRoleName,
        AssumeRolePolicyDocument: JSON.stringify({
          Version: "2012-10-17",
          Statement: [
            {
              Effect: "Allow",
              Principal: { Service: "lambda.amazonaws.com" },
              Action: "sts:AssumeRole",
            },
          ],
        }),
      }),
    ),
    clients.iam.send(
      new CreateRoleCommand({
        RoleName: sfnRoleName,
        AssumeRolePolicyDocument: JSON.stringify({
          Version: "2012-10-17",
          Statement: [
            {
              Effect: "Allow",
              Principal: { Service: "states.amazonaws.com" },
              Action: "sts:AssumeRole",
            },
          ],
        }),
      }),
    ),
    bundleTypeScriptLambda(VALIDATE_HANDLER_PATH),
  ]);

  const lambdaRoleArn = lambdaRoleResp.Role?.Arn;
  const sfnRoleArn = sfnRoleResp.Role?.Arn;
  if (!lambdaRoleArn || !sfnRoleArn) {
    throw new Error("IAM CreateRole returned no Role.Arn");
  }

  const fnResp = await clients.lambda.send(
    new CreateFunctionCommand({
      FunctionName: functionName,
      Runtime: "nodejs22.x",
      Role: lambdaRoleArn,
      Handler: "index.handler",
      Code: { ZipFile: zipBytes },
    }),
  );
  await waitUntilFunctionActiveV2(
    { client: clients.lambda, maxWaitTime: 30 },
    { FunctionName: functionName },
  );

  const functionArn = fnResp.FunctionArn;
  if (!functionArn) {
    throw new Error("Lambda CreateFunction returned no FunctionArn");
  }

  await clients.iam.send(
    new PutRolePolicyCommand({
      RoleName: sfnRoleName,
      PolicyName: "InvokeValidateOrderLambda",
      PolicyDocument: JSON.stringify({
        Version: "2012-10-17",
        Statement: [
          {
            Effect: "Allow",
            Action: ["lambda:InvokeFunction"],
            Resource: functionArn,
          },
        ],
      }),
    }),
  );

  const definition = readFileSync(VALIDATE_ASL_PATH, "utf-8").replaceAll(
    "${VALIDATE_ORDER_FN_ARN}",
    functionArn,
  );
  const smResp = await clients.sfn.send(
    new CreateStateMachineCommand({
      name: `validate-order-workflow-${runId}`,
      definition,
      roleArn: sfnRoleArn,
      type: "STANDARD",
    }),
  );
  if (!smResp.stateMachineArn) {
    throw new Error("SFN CreateStateMachine returned no stateMachineArn");
  }

  return { functionArn, stateMachineArn: smResp.stateMachineArn };
}
