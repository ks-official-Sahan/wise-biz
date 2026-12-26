import { describe, expect, it, vi } from "vitest";

import {
  ALL_ENV_FRAGMENTS,
  EnvError,
  assertProductionEnv,
  assertTogether,
  authEnv,
  chainerEnv,
  cloudflareAccessEnv,
  databaseEnv,
  defineEnv,
  mailEnv,
  httpEnv,
  identityDbEnv,
  mcpIdentityDbEnv,
  storeMcpDbEnv,
  kafkaEnv,
  observabilityEnv,
  redisEnv,
  storageEnv,
  workerEnv,
} from "./index.ts";

const SECRET = "sup3r-s3cret-value-that-must-never-leak";
const good = {
  DATABASE_URL: "postgres://wb_app:wb_app@localhost:5432/wise_biz",
  REDIS_URL: "redis://localhost:6379",
};

describe("defineEnv", () => {
  it("returns a frozen typed object with defaults and coercion", () => {
    const env = defineEnv({ ...databaseEnv, ...redisEnv }, { ...good, DATABASE_POOL_MAX: "25" });
    expect(env.DATABASE_POOL_MAX).toBe(25);
    expect(env.DATABASE_MIGRATOR_URL).toBeUndefined();
    expect(Object.isFrozen(env)).toBe(true);
    const def = defineEnv({ ...databaseEnv, ...redisEnv }, good);
    expect(def.DATABASE_POOL_MAX).toBe(10);
  });

  it("applies observability and storage defaults", () => {
    const o = defineEnv(observabilityEnv, { NODE_ENV: "development" });
    expect(o.NODE_ENV).toBe("development");
    expect(o.LOG_LEVEL).toBe("info");
    const s = defineEnv(storageEnv, {
      STORAGE_BUCKET: "b",
      STORAGE_ACCESS_KEY_ID: "a",
      STORAGE_SECRET_ACCESS_KEY: "s",
      STORAGE_FORCE_PATH_STYLE: "true",
    });
    expect(s.STORAGE_REGION).toBe("us-east-1");
    expect(s.STORAGE_FORCE_PATH_STYLE).toBe(true);
  });

  it("parses kafka brokers into a frozen array", () => {
    const env = defineEnv(kafkaEnv, { KAFKA_BROKERS: " a:1, b:2 ,," });
    expect(env.KAFKA_BROKERS).toEqual(["a:1", "b:2"]);
    expect(Object.isFrozen(env.KAFKA_BROKERS)).toBe(true);
    expect(() => defineEnv(kafkaEnv, { KAFKA_BROKERS: " , " })).toThrow(EnvError);
  });

  it("treats empty string as unset", () => {
    const env = defineEnv(databaseEnv, {
      ...good,
      DATABASE_MIGRATOR_URL: "",
      DATABASE_POOL_MAX: "",
    });
    expect(env.DATABASE_MIGRATOR_URL).toBeUndefined();
    expect(env.DATABASE_POOL_MAX).toBe(10);
    expect(() => defineEnv(redisEnv, { REDIS_URL: "" })).toThrow(/REDIS_URL: required/);
  });

  it("lists every invalid key sorted, with kinds and no values", () => {
    const source = {
      DATABASE_URL: `mysql://u:${SECRET}@h/db`,
      REDIS_URL: `not a url ${SECRET}`,
      AUTH_SECRET: SECRET.slice(0, 10),
      DATABASE_POOL_MAX: `999${SECRET}`,
      EMAIL_PROVIDER: SECRET,
      MAIL_FROM: `nope${SECRET}`,
    };
    let caught: unknown;
    try {
      defineEnv({ ...databaseEnv, ...redisEnv, ...authEnv, ...mailEnv }, source);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(EnvError);
    const err = caught as EnvError;
    expect(err.keys).toEqual([...err.keys].sort());
    expect(err.keys).toEqual([
      "AUTH_SECRET",
      "AUTH_URL",
      "DATABASE_POOL_MAX",
      "DATABASE_URL",
      "EMAIL_PROVIDER",
      "MAIL_FROM",
      "REDIS_URL",
    ]);
    expect(err.message).toContain("AUTH_URL: required");
    expect(err.message).toContain("REDIS_URL: invalid url");
    expect(err.message).toContain("DATABASE_URL: invalid postgres url");
    for (const text of [
      err.message,
      String(err),
      JSON.stringify(err),
      err.stack ?? "",
      err.keys.join(),
    ]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(SECRET.slice(0, 10));
    }
  });

  it("defaults to process.env", () => {
    // Stubbed, so the shell's own REDIS_URL cannot decide the outcome.
    vi.stubEnv("REDIS_URL", "not a url");
    try {
      expect(() => defineEnv({ ...redisEnv })).toThrow(EnvError);
      vi.stubEnv("REDIS_URL", "redis://localhost:6379");
      expect(defineEnv({ ...redisEnv }).REDIS_URL).toBe("redis://localhost:6379");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("assertProductionEnv", () => {
  const ok = { NODE_ENV: "production", AUTH_SECRET: "x".repeat(32), EMAIL_PROVIDER: "smtp" };

  it("refuses the .env.example customer master key in production and never echoes it", () => {
    const placeholder = "dev-only-change-me-customer-kek-0123456789A";
    expect(() => {
      assertProductionEnv({ ...ok, CUSTOMER_KEK: placeholder });
    }).toThrow(/CUSTOMER_KEK/);
    expect(() => {
      assertProductionEnv({ ...ok, CUSTOMER_KEK: "Zq3".repeat(14) + "A" });
    }).not.toThrow();
    try {
      assertProductionEnv({ ...ok, CUSTOMER_KEK: placeholder });
    } catch (error) {
      expect(String(error)).not.toContain(placeholder);
    }
  });

  it("refuses the .env.example entitlement signing key in production and never echoes it", () => {
    const dev = "duvo4OFOcRU77OW5JlFJiTMmgfEiVpeTbTQn7z1ypzY";
    expect(() => {
      assertProductionEnv({ ...ok, ENTITLEMENT_SIGNING_KEY: dev });
    }).toThrow(/ENTITLEMENT_SIGNING_KEY/);
    expect(() => {
      assertProductionEnv({ ...ok, ENTITLEMENT_SIGNING_KEY: "Zq3".repeat(14) + "A" });
    }).not.toThrow();
    try {
      assertProductionEnv({ ...ok, ENTITLEMENT_SIGNING_KEY: dev });
    } catch (error) {
      expect(String(error)).not.toContain(dev);
    }
  });

  it("refuses the billing gateway simulator in production and never echoes its secret", () => {
    const secret = "billing-secret-for-dev-only-0123456789abcdef";
    expect(() => {
      assertProductionEnv({ ...ok, BILLING_GATEWAY_SECRET: secret });
    }).toThrow(/BILLING_GATEWAY_SECRET/);
    try {
      assertProductionEnv({ ...ok, BILLING_GATEWAY_SECRET: secret });
    } catch (error) {
      expect(String(error)).not.toContain(secret);
    }
  });

  it("refuses the payments simulator in production and never echoes its secret", () => {
    const secret = "sim-secret-for-dev-only-0123456789abcdef";
    expect(() => {
      assertProductionEnv({ ...ok, PAYMENTS_SIMULATOR_SECRET: secret });
    }).toThrow(/PAYMENTS_SIMULATOR_SECRET/);
    expect(() => {
      assertProductionEnv(ok);
    }).not.toThrow();
    try {
      assertProductionEnv({ ...ok, PAYMENTS_SIMULATOR_SECRET: secret });
    } catch (error) {
      expect(String(error)).not.toContain(secret);
    }
  });

  it("holds the PIN pepper to the same bar as a secret: not short, not the .env.example placeholder", () => {
    const placeholder = "dev-only-change-me-pin-pepper-0123456789ab";
    expect(() => {
      assertProductionEnv({ ...ok, PIN_PEPPER: placeholder });
    }).toThrow(/PIN_PEPPER/);
    expect(() => {
      assertProductionEnv({ ...ok, PIN_PEPPER: "short" });
    }).toThrow(/PIN_PEPPER/);
    expect(() => {
      assertProductionEnv({ ...ok, PIN_PEPPER: "q".repeat(40) });
    }).not.toThrow();
    try {
      assertProductionEnv({ ...ok, PIN_PEPPER: placeholder });
    } catch (error) {
      expect(String(error)).not.toContain(placeholder);
    }
  });

  it("rejects .env.example dev placeholders without echoing them", () => {
    const placeholder = "dev-only-change-me-dev-only-change-me";
    try {
      assertProductionEnv({
        ...ok,
        AUTH_SECRET: placeholder,
        STORAGE_SECRET_ACCESS_KEY: "wb-dev-secret-change-me",
      });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).toMatch(/AUTH_SECRET: dev placeholder/);
      expect(String(error)).toMatch(/STORAGE_SECRET_ACCESS_KEY: dev placeholder/);
      expect(String(error)).not.toContain(placeholder);
    }
  });

  it("rejects dev-default database passwords without echoing them", () => {
    const urls = {
      DATABASE_URL: "postgres://wb_app:wb_app@db:5432/x",
      DATABASE_MIGRATOR_URL: "postgres://wb_migrator:wb_migrator@db:5432/x",
      DATABASE_WORKER_URL: "postgres://wb_worker:wb_worker@db:5432/x",
      DATABASE_CHAINER_URL: "postgres://wb_chainer:wb_chainer@db:5432/x",
      DATABASE_IDENTITY_URL: "postgres://wb_identity:wb_identity@db:5432/x",
    };
    try {
      assertProductionEnv({ ...ok, ...urls });
      expect.unreachable();
    } catch (error) {
      const keys = (error as EnvError).keys;
      expect(keys).toEqual(Object.keys(urls).sort());
      expect(String(error)).not.toMatch(/wb_app:wb_app|wb_worker:wb_worker/);
    }
    expect(() => {
      assertProductionEnv({
        ...ok,
        DATABASE_URL: "postgres://wb_app:s3cr3t-prod-pw@db:5432/x",
        DATABASE_WORKER_URL: "not a url",
      });
    }).not.toThrow();
  });

  it("is a no-op in development and test", () => {
    expect(() => {
      assertProductionEnv({ NODE_ENV: "development", AUTH_SECRET: "a" });
    }).not.toThrow();
    expect(() => {
      assertProductionEnv({ NODE_ENV: "test" });
    }).not.toThrow();
  });

  it("throws when NODE_ENV is missing or unknown", () => {
    expect(() => {
      assertProductionEnv({});
    }).toThrow(EnvError);
    expect(() => {
      assertProductionEnv({ NODE_ENV: "" });
    }).toThrow(/NODE_ENV/);
    expect(() => {
      assertProductionEnv({ NODE_ENV: "prod" });
    }).toThrow(/NODE_ENV/);
  });

  it("NODE_ENV has no default", () => {
    expect(() => defineEnv(observabilityEnv, {})).toThrow(/NODE_ENV: required/);
  });

  it("accepts a valid production env", () => {
    expect(() => {
      assertProductionEnv(ok);
    }).not.toThrow();
  });

  it("rejects missing or short AUTH_SECRET and other short *_SECRET", () => {
    expect(() => {
      assertProductionEnv({ ...ok, AUTH_SECRET: undefined });
    }).toThrow(/AUTH_SECRET: required/);
    expect(() => {
      assertProductionEnv({ ...ok, AUTH_SECRET: SECRET.slice(0, 31) });
    }).toThrow(/AUTH_SECRET/);
    try {
      assertProductionEnv({ ...ok, WEBHOOK_SECRET: SECRET.slice(0, 8) });
      expect.unreachable();
    } catch (e) {
      expect((e as EnvError).keys).toEqual(["WEBHOOK_SECRET"]);
      expect(String(e)).not.toContain(SECRET.slice(0, 8));
    }
  });

  it("asks only for the keys a service declares: one without an auth secret boots, its other checks stay", () => {
    const bare = { ...ok, AUTH_SECRET: undefined };
    expect(() => {
      assertProductionEnv(bare, []);
    }).not.toThrow();
    expect(() => {
      assertProductionEnv(bare);
    }).toThrow(/AUTH_SECRET: required/);
    expect(() => {
      assertProductionEnv({ ...bare, WEBHOOK_SECRET: "short" }, []);
    }).toThrow(/WEBHOOK_SECRET/);
  });

  it("rejects the capture email provider; an unset one means auto and is allowed", () => {
    expect(() => {
      assertProductionEnv({ ...ok, EMAIL_PROVIDER: "capture" });
    }).toThrow(/EMAIL_PROVIDER/);
    expect(() => {
      assertProductionEnv({ ...ok, EMAIL_PROVIDER: undefined });
    }).not.toThrow();
  });
});

describe("httpEnv", () => {
  it("applies defaults and parses lists/bools", () => {
    const d = defineEnv(httpEnv, {});
    expect(d.PORT).toBe(3001);
    expect(d.CORS_ORIGINS).toEqual([]);
    expect(d.TRUST_PROXY_HOPS).toBe(0);
    const e = defineEnv(httpEnv, {
      PORT: "8080",
      CORS_ORIGINS: "http://a.test, http://b.test",
    });
    expect(e.PORT).toBe(8080);
    expect(e.CORS_ORIGINS).toEqual(["http://a.test", "http://b.test"]);
  });
});

describe("httpEnv hardening", () => {
  it("bounds TRUST_PROXY_HOPS", () => {
    expect(defineEnv(httpEnv, { TRUST_PROXY_HOPS: "2" }).TRUST_PROXY_HOPS).toBe(2);
    for (const bad of ["-1", "11", "1.5", "x"]) {
      expect(() => defineEnv(httpEnv, { TRUST_PROXY_HOPS: bad })).toThrow(/TRUST_PROXY_HOPS/);
    }
  });

  it("production rejects a wildcard CORS origin, development tolerates it", () => {
    const prod = { NODE_ENV: "production", AUTH_SECRET: "x".repeat(40), EMAIL_PROVIDER: "smtp" };
    expect(() => {
      assertProductionEnv({ ...prod, CORS_ORIGINS: "https://a.test, *" });
    }).toThrow(/CORS_ORIGINS/);
    expect(() => {
      assertProductionEnv({ ...prod, CORS_ORIGINS: "https://a.test" });
    }).not.toThrow();
    expect(() => {
      assertProductionEnv({ NODE_ENV: "development", CORS_ORIGINS: "*" });
    }).not.toThrow();
  });
});

describe("workerEnv", () => {
  const url = "postgres://wb_worker:wb_worker@localhost:5432/wise_biz";
  it("requires the worker URL and defaults tuning", () => {
    expect(() => defineEnv(workerEnv, {})).toThrow(/DATABASE_WORKER_URL/);
    const d = defineEnv(workerEnv, { DATABASE_WORKER_URL: url });
    expect(d.WORKER_RELAY_BATCH).toBe(500);
    expect(d.WORKER_IDLE_MS).toBe(250);
  });
  it("bounds tuning", () => {
    expect(() =>
      defineEnv(workerEnv, { DATABASE_WORKER_URL: url, WORKER_RELAY_BATCH: "0" }),
    ).toThrow(/WORKER_RELAY_BATCH/);
  });
});

describe("chainerEnv", () => {
  const url = "postgres://wb_chainer:wb_chainer@localhost:5432/wise_biz";
  it("requires the chainer URL and defaults the interval", () => {
    expect(() => defineEnv(chainerEnv, {})).toThrow(/DATABASE_CHAINER_URL/);
    expect(defineEnv(chainerEnv, { DATABASE_CHAINER_URL: url }).AUDIT_CHAIN_INTERVAL_MS).toBe(2000);
  });
  it("bounds the interval", () => {
    expect(() =>
      defineEnv(chainerEnv, { DATABASE_CHAINER_URL: url, AUDIT_CHAIN_INTERVAL_MS: "5" }),
    ).toThrow(/AUDIT_CHAIN_INTERVAL_MS/);
  });
});

describe("identityDbEnv", () => {
  it("requires a postgres URL for the identity role", () => {
    expect(() => defineEnv(identityDbEnv, {})).toThrow(/DATABASE_IDENTITY_URL/);
    expect(() => defineEnv(identityDbEnv, { DATABASE_IDENTITY_URL: "mysql://x/y" })).toThrow(
      /DATABASE_IDENTITY_URL: invalid postgres url/,
    );
    const url = "postgres://wb_identity:wb_identity@localhost:5432/wise_biz";
    expect(defineEnv(identityDbEnv, { DATABASE_IDENTITY_URL: url }).DATABASE_IDENTITY_URL).toBe(
      url,
    );
  });
});

describe("mcpIdentityDbEnv", () => {
  it("requires a postgres URL, and refuses the dev password in production", () => {
    expect(() => defineEnv(mcpIdentityDbEnv, {})).toThrow(/DATABASE_MCP_IDENTITY_URL/);
    expect(() => {
      assertProductionEnv(
        {
          NODE_ENV: "production",
          DATABASE_MCP_IDENTITY_URL: "postgres://wb_mcp:wb_mcp@db:5432/x",
        },
        [],
      );
    }).toThrow(/DATABASE_MCP_IDENTITY_URL/);
  });
});

describe("storeMcpDbEnv", () => {
  it("requires a postgres URL, and refuses the dev password in production", () => {
    expect(() => defineEnv(storeMcpDbEnv, {})).toThrow(/DATABASE_STORE_MCP_URL/);
    expect(() => {
      assertProductionEnv(
        {
          NODE_ENV: "production",
          DATABASE_STORE_MCP_URL: "postgres://wb_store_mcp:wb_store_mcp@db:5432/x",
        },
        [],
      );
    }).toThrow(/DATABASE_STORE_MCP_URL/);
  });
});

describe("registry", () => {
  it("has all fragments", () => {
    expect(Object.keys(ALL_ENV_FRAGMENTS)).toContain("kafka");
  });
});

describe("Cloudflare Access settings", () => {
  const domain = "https://acme-team.cloudflareaccess.com";

  it("are optional in the shape and accept the team domain", () => {
    expect(defineEnv(cloudflareAccessEnv, {})).toEqual({});
    expect(
      defineEnv(cloudflareAccessEnv, { CF_ACCESS_TEAM_DOMAIN: domain, CF_ACCESS_AUD: "tag" }),
    ).toEqual({ CF_ACCESS_TEAM_DOMAIN: domain, CF_ACCESS_AUD: "tag" });
  });

  it.each([
    "acme-team",
    "http://acme-team.cloudflareaccess.com",
    `${domain}/`,
    "https://acme-team.example.test",
    "https://evil.test/.cloudflareaccess.com",
  ])("refuse the team domain %s without echoing it", (value) => {
    const run = () => defineEnv(cloudflareAccessEnv, { CF_ACCESS_TEAM_DOMAIN: value });
    expect(run).toThrow("CF_ACCESS_TEAM_DOMAIN");
    expect(run).not.toThrow(value);
  });

  it("must be set together", () => {
    const keys = ["CF_ACCESS_TEAM_DOMAIN", "CF_ACCESS_AUD"];
    expect(() => {
      assertTogether({}, keys);
    }).not.toThrow();
    expect(() => {
      assertTogether({ CF_ACCESS_TEAM_DOMAIN: domain, CF_ACCESS_AUD: "tag" }, keys);
    }).not.toThrow();
    const run = () => {
      assertTogether({ CF_ACCESS_TEAM_DOMAIN: domain }, keys);
    };
    expect(run).toThrow(EnvError);
    expect(run).toThrow("CF_ACCESS_AUD");
    expect(run).not.toThrow(domain);
  });
});
