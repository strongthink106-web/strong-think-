import test from "node:test";
import assert from "node:assert/strict";
import { createTenantService, TenantError } from "../src/tenants/service.js";

function unusedDb() {
  return { collection() { return {}; } };
}

test("tenant service rejects invalid owner identity, reserved slugs and unsupported categories", async () => {
  const service = createTenantService({ db: unusedDb(), platformBaseDomain: "platform.example.test" });
  await assert.rejects(
    service.createTenant({ ownerUserId: "not-an-object-id", name: "Example Shop", slug: "example-shop", category: "fashion" }),
    (error) => error instanceof TenantError && error.code === "invalid_account_session"
  );
  await assert.rejects(
    service.createTenant({ ownerUserId: "0123456789abcdef01234567", name: "Example Shop", slug: "admin", category: "fashion" }),
    (error) => error instanceof TenantError && error.code === "invalid_or_reserved_store_slug"
  );
  await assert.rejects(
    service.createTenant({ ownerUserId: "0123456789abcdef01234567", name: "Example Shop", slug: "example-shop", category: "unknown" }),
    (error) => error instanceof TenantError && error.code === "unsupported_store_category"
  );
});

test("tenant creation remains disabled until a platform base hostname is configured", async () => {
  const service = createTenantService({ db: unusedDb(), platformBaseDomain: "" });
  await assert.rejects(
    service.createTenant({ ownerUserId: "0123456789abcdef01234567", name: "Example Shop", slug: "example-shop", category: "fashion" }),
    (error) => error instanceof TenantError && error.code === "platform_domain_not_configured" && error.statusCode === 503
  );
});

test("tenant service rejects malformed platform hostnames", async () => {
  const service = createTenantService({ db: unusedDb(), platformBaseDomain: "https://platform.example.test/path" });
  await assert.rejects(
    service.createTenant({ ownerUserId: "0123456789abcdef01234567", name: "Example Shop", slug: "example-shop", category: "fashion" }),
    (error) => error instanceof TenantError && error.code === "platform_domain_not_configured"
  );
});


test("tenant creation rejects hostnames that exceed DNS length limits", async () => {
  const longDomain = ["a".repeat(63), "b".repeat(63), "c".repeat(63)].join(".");
  const service = createTenantService({ db: unusedDb(), platformBaseDomain: longDomain });
  await assert.rejects(
    service.createTenant({
      ownerUserId: "0123456789abcdef01234567",
      name: "Long Domain Shop",
      slug: "a".repeat(61) + "bc",
      category: "fashion"
    }),
    (error) => error instanceof TenantError && error.code === "platform_domain_not_configured"
  );
});
