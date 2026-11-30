import { EventBridgeClient, PutEventsCommand } from "@aws-sdk/client-eventbridge";
import { EVENT_SOURCE, createStreamHandler, type Publisher } from "./events.js";

const busName = process.env.EVENT_BUS_NAME;
if (!busName) throw new Error("EVENT_BUS_NAME is not set");

const eventBridge = new EventBridgeClient({});

const publisher: Publisher = {
  async publish(events) {
    const res = await eventBridge.send(
      new PutEventsCommand({
        Entries: events.map((e) => ({
          EventBusName: busName,
          Source: EVENT_SOURCE,
          DetailType: e.type,
          Detail: JSON.stringify(e),
        })),
      }),
    );
    // PutEvents can partially fail with a 200: failed entries carry an ErrorCode.
    return (res.Entries ?? []).flatMap((entry, i) => (entry.ErrorCode ? [i] : []));
  },
};

export const handler = createStreamHandler(publisher, (entry) => console.log(JSON.stringify(entry)));
