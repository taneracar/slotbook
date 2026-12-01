import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import { CfnStage, HttpApi, HttpMethod } from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import { Alarm, ComparisonOperator, TreatMissingData } from "aws-cdk-lib/aws-cloudwatch";
import { AttributeType, Billing, StreamViewType, TableV2 } from "aws-cdk-lib/aws-dynamodb";
import { EventBus } from "aws-cdk-lib/aws-events";
import { Architecture, Code, FilterCriteria, FilterRule, Function, Runtime, StartingPosition } from "aws-cdk-lib/aws-lambda";
import { DynamoEventSource, SqsDlq } from "aws-cdk-lib/aws-lambda-event-sources";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { Queue } from "aws-cdk-lib/aws-sqs";
import type { Construct } from "constructs";
import { TABLE } from "../src/store/schema.js";

export interface SlotbookStackProps extends StackProps {
  /** Directory holding the esbuild output (dist/api, dist/stream). */
  bundleDir: string;
  /** Keep the table when the stack is deleted. Default true; set false for throwaway dev stacks. */
  retainData?: boolean;
}

export class SlotbookStack extends Stack {
  constructor(scope: Construct, id: string, props: SlotbookStackProps) {
    super(scope, id, props);
    const retain = props.retainData ?? true;

    const table = new TableV2(this, "Table", {
      partitionKey: { name: TABLE.partitionKey, type: AttributeType.STRING },
      sortKey: { name: TABLE.sortKey, type: AttributeType.STRING },
      billing: Billing.onDemand(),
      timeToLiveAttribute: TABLE.ttlAttribute,
      dynamoStream: StreamViewType.NEW_AND_OLD_IMAGES,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: retain,
      removalPolicy: retain ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
      globalSecondaryIndexes: [
        {
          indexName: TABLE.gsi1.name,
          partitionKey: { name: TABLE.gsi1.partitionKey, type: AttributeType.STRING },
          sortKey: { name: TABLE.gsi1.sortKey, type: AttributeType.STRING },
        },
      ],
    });

    const bus = new EventBus(this, "Events", { eventBusName: `${this.stackName}-events` });

    const common = {
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      handler: "index.handler",
      memorySize: 256,
    };

    const apiFn = new Function(this, "ApiFn", {
      ...common,
      code: Code.fromAsset(`${props.bundleDir}/api`),
      timeout: Duration.seconds(10),
      environment: { TABLE_NAME: table.tableName, NODE_OPTIONS: "--enable-source-maps" },
      logGroup: new LogGroup(this, "ApiLogs", { retention: RetentionDays.TWO_WEEKS, removalPolicy: RemovalPolicy.DESTROY }),
    });
    table.grantReadWriteData(apiFn);

    const api = new HttpApi(this, "HttpApi", { apiName: `${this.stackName}-api` });
    const integration = new HttpLambdaIntegration("ApiIntegration", apiFn);
    const routes: [string, HttpMethod][] = [
      ["/resources", HttpMethod.GET],
      ["/resources/{resourceId}/availability", HttpMethod.GET],
      ["/reservations", HttpMethod.POST],
      ["/reservations/{id}", HttpMethod.GET],
      ["/reservations/{id}", HttpMethod.DELETE],
      ["/reservations/{id}/confirm", HttpMethod.POST],
      ["/customers/{customerId}/reservations", HttpMethod.GET],
    ];
    for (const [path, method] of routes) api.addRoutes({ path, methods: [method], integration });
    // Account-level burst protection for a public, unauthenticated demo API.
    const stage = api.defaultStage!.node.defaultChild as CfnStage;
    stage.defaultRouteSettings = { throttlingRateLimit: 50, throttlingBurstLimit: 100 };

    const dlq = new Queue(this, "StreamDlq", { retentionPeriod: Duration.days(14), enforceSSL: true });
    const streamFn = new Function(this, "StreamFn", {
      ...common,
      code: Code.fromAsset(`${props.bundleDir}/stream`),
      timeout: Duration.seconds(30),
      environment: { EVENT_BUS_NAME: bus.eventBusName, NODE_OPTIONS: "--enable-source-maps" },
      logGroup: new LogGroup(this, "StreamLogs", { retention: RetentionDays.TWO_WEEKS, removalPolicy: RemovalPolicy.DESTROY }),
    });
    streamFn.addEventSource(
      new DynamoEventSource(table, {
        startingPosition: StartingPosition.TRIM_HORIZON,
        batchSize: 25,
        maxBatchingWindow: Duration.seconds(1),
        bisectBatchOnError: true,
        retryAttempts: 5,
        reportBatchItemFailures: true,
        onFailure: new SqsDlq(dlq),
        // Inserts are new holds, never events: drop them before they cost an invocation.
        filters: [FilterCriteria.filter({ eventName: FilterRule.or("MODIFY", "REMOVE") })],
      }),
    );
    bus.grantPutEventsTo(streamFn);

    new Alarm(this, "StreamDlqNotEmpty", {
      alarmDescription: "Reservation events failed to publish after retries; inspect the DLQ",
      metric: dlq.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(1) }),
      threshold: 0,
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
    new Alarm(this, "ApiErrors", {
      alarmDescription: "API Lambda is throwing",
      metric: apiFn.metricErrors({ period: Duration.minutes(5) }),
      threshold: 5,
      evaluationPeriods: 1,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });

    new CfnOutput(this, "ApiUrl", { value: api.apiEndpoint });
    new CfnOutput(this, "TableName", { value: table.tableName });
    new CfnOutput(this, "EventBusName", { value: bus.eventBusName });
  }
}
