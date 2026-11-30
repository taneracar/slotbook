import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { SlotbookStack } from "../infra/stack.js";
import { createTableInput } from "../src/store/localTable.js";
import { TABLE } from "../src/store/schema.js";

function synth(retainData?: boolean) {
  const app = new App();
  const stack = new SlotbookStack(app, "Test", { bundleDir: "dist", retainData });
  return Template.fromStack(stack);
}

const t = synth();
const resources = (type: string) => Object.entries(t.findResources(type));
const fnLogicalId = (prefix: string) => resources("AWS::Lambda::Function").find(([id]) => id.startsWith(prefix))![0];

function policyStatements(fnPrefix: string): { Action: string | string[]; Resource: unknown }[] {
  const roleRef = t.findResources("AWS::Lambda::Function")[fnLogicalId(fnPrefix)]!.Properties.Role["Fn::GetAtt"][0];
  return resources("AWS::IAM::Policy")
    .filter(([, p]) => p.Properties.Roles.some((r: { Ref: string }) => r.Ref === roleRef))
    .flatMap(([, p]) => p.Properties.PolicyDocument.Statement);
}
const actions = (fnPrefix: string) => policyStatements(fnPrefix).flatMap((s) => [s.Action].flat());

describe("table", () => {
  it("matches the layout the code and the local emulator use (no drift)", () => {
    const [, table] = resources("AWS::DynamoDB::GlobalTable")[0]!;
    const local = createTableInput("x");
    expect(table.Properties.KeySchema).toEqual(local.KeySchema);
    expect(new Set(table.Properties.AttributeDefinitions.map(JSON.stringify))).toEqual(new Set(local.AttributeDefinitions!.map((a) => JSON.stringify(a))));
    expect(table.Properties.GlobalSecondaryIndexes).toEqual([
      expect.objectContaining({ IndexName: TABLE.gsi1.name, KeySchema: local.GlobalSecondaryIndexes![0]!.KeySchema, Projection: { ProjectionType: "ALL" } }),
    ]);
  });

  it("is on-demand, with TTL, a change stream, PITR and deletion protection", () => {
    t.hasResourceProperties("AWS::DynamoDB::GlobalTable", {
      BillingMode: "PAY_PER_REQUEST",
      TimeToLiveSpecification: { AttributeName: TABLE.ttlAttribute, Enabled: true },
      StreamSpecification: { StreamViewType: "NEW_AND_OLD_IMAGES" },
      Replicas: [Match.objectLike({ PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true }, DeletionProtectionEnabled: true })],
    });
    t.hasResource("AWS::DynamoDB::GlobalTable", { DeletionPolicy: "Retain", UpdateReplacePolicy: "Retain" });
  });

  it("a throwaway stack can opt out of retention", () => {
    const dev = synth(false);
    dev.hasResource("AWS::DynamoDB::GlobalTable", { DeletionPolicy: "Delete" });
    dev.hasResourceProperties("AWS::DynamoDB::GlobalTable", { Replicas: [Match.objectLike({ DeletionProtectionEnabled: false })] });
  });
});

describe("functions", () => {
  it("both run Node 24 on arm64 from the esbuild bundle", () => {
    for (const [, fn] of resources("AWS::Lambda::Function")) {
      expect(fn.Properties).toMatchObject({ Runtime: "nodejs24.x", Architectures: ["arm64"], Handler: "index.handler" });
    }
  });

  it("the API function can use the table but cannot publish events", () => {
    const a = actions("ApiFn");
    expect(a).toEqual(expect.arrayContaining(["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:Query", "dynamodb:GetItem"]));
    expect(a.some((x) => x.startsWith("events:"))).toBe(false);
    expect(a).not.toContain("dynamodb:*");
  });

  it("the stream function can read the stream and publish, but not write the table", () => {
    const a = actions("StreamFn");
    expect(a).toEqual(expect.arrayContaining(["events:PutEvents", "dynamodb:GetRecords", "dynamodb:GetShardIterator"]));
    for (const write of ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:BatchWriteItem"]) {
      expect(a).not.toContain(write);
    }
  });

  it("log groups expire instead of growing forever", () => {
    for (const [, lg] of resources("AWS::Logs::LogGroup")) expect(lg.Properties.RetentionInDays).toBe(14);
  });
});

describe("stream wiring", () => {
  it("retries safely and parks poison batches in a DLQ", () => {
    t.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      StartingPosition: "TRIM_HORIZON",
      BisectBatchOnFunctionError: true,
      MaximumRetryAttempts: 5,
      FunctionResponseTypes: ["ReportBatchItemFailures"],
      DestinationConfig: { OnFailure: { Destination: Match.anyValue() } },
      FilterCriteria: { Filters: [{ Pattern: JSON.stringify({ eventName: ["MODIFY", "REMOVE"] }) }] },
    });
    t.hasResourceProperties("AWS::CloudWatch::Alarm", {
      MetricName: "ApproximateNumberOfMessagesVisible",
      ComparisonOperator: "GreaterThanThreshold",
      Threshold: 0,
    });
  });
});

describe("HTTP API", () => {
  it("exposes exactly the routes the router handles", () => {
    const keys = resources("AWS::ApiGatewayV2::Route").map(([, r]) => r.Properties.RouteKey).sort();
    expect(keys).toEqual([
      "DELETE /reservations/{id}",
      "GET /customers/{customerId}/reservations",
      "GET /reservations/{id}",
      "GET /resources",
      "GET /resources/{resourceId}/availability",
      "POST /reservations",
      "POST /reservations/{id}/confirm",
    ]);
  });

  it("throttles the default stage", () => {
    t.hasResourceProperties("AWS::ApiGatewayV2::Stage", {
      DefaultRouteSettings: { ThrottlingRateLimit: 50, ThrottlingBurstLimit: 100 },
    });
  });
});
