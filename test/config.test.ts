import { describe, expect, it } from "vitest";

import { deliveryUrlOf, readConfig } from "../src/config.js";

describe("configuration", () => {
  it("refuses memory storage and no public address in production", () => {
    expect(() =>
      readConfig({
        NODE_ENV: "production",
        DATALAYER_SLACK_STORE: "memory",
        DATALAYER_SLACK_PUBLIC_URL: "https://slack.example",
      }),
    ).toThrow(/durable installation/);
    expect(() => readConfig({ NODE_ENV: "production" })).toThrow(
      /DATALAYER_SLACK_PUBLIC_URL/,
    );
  });

  it("needs no Slack app of its own: every app is brought", () => {
    const config = readConfig({ NODE_ENV: "test" });
    for (const name of Object.keys(config))
      expect(name).not.toMatch(
        /SIGNING_SECRET|CLIENT_|STATE_SECRET|REDIRECT_URI|BOT_TOKEN|BOT_USER_ID|TEAM_ID|APP_TOKEN|SLACK_APP_ID|TRANSPORT/,
      );
  });

  it("requires the Solr collection's settings and an encryption key for Solr", () => {
    const solr = {
      DATALAYER_SLACK_STORE: "solr",
      NODE_ENV: "test",
    };
    expect(() => readConfig(solr)).toThrow(/DATALAYER_SOLR_URL/);
    expect(() => readConfig(solr)).toThrow(/DATALAYER_SOLR_PASSWORD/);
    expect(() => readConfig(solr)).toThrow(
      /DATALAYER_SLACK_TOKEN_ENCRYPTION_KEY/,
    );
    expect(() =>
      readConfig({
        ...solr,
        DATALAYER_SOLR_URL: "http://solr.example/api",
        DATALAYER_SOLR_USERNAME: "solr",
        DATALAYER_SOLR_PASSWORD: "p",
        DATALAYER_SLACK_TOKEN_ENCRYPTION_KEY: "k",
      }),
    ).toThrow(/ending in \/solr/);
    const config = readConfig({
      ...solr,
      DATALAYER_SOLR_URL: "http://solr.example/solr",
      DATALAYER_SOLR_USERNAME: "solr",
      DATALAYER_SOLR_PASSWORD: "p",
      DATALAYER_SLACK_TOKEN_ENCRYPTION_KEY: "k",
    });
    expect(config.DATALAYER_SLACK_SOLR_COLLECTION).toBe("slack");
  });

  it("is pushed deliveries at its public HTTPS origin, else reads the outbox", () => {
    expect(
      deliveryUrlOf(
        { DATALAYER_SLACK_PUBLIC_URL: "https://hooks.example/any/path" },
        "inst-1",
      ),
    ).toBe("https://hooks.example/datalayer/deliveries/inst-1");
    expect(
      deliveryUrlOf(
        { DATALAYER_SLACK_PUBLIC_URL: "http://localhost:3000" },
        "i",
      ),
    ).toBeUndefined();
    expect(deliveryUrlOf({}, "i")).toBeUndefined();
  });
});
