import { describe, expect, it } from "vitest";
import { browserAddress } from "./browser-address.js";

describe("browser address bar", () => {
  it.each([
    [" example.com/orders?q=42#row ", "https://example.com/orders?q=42#row"],
    ["example.com:8443", "https://example.com:8443/"],
    ["erp:8080/orders?q=42#row", "https://erp:8080/orders?q=42#row"],
    ["erp-dev:65535", "https://erp-dev:65535/"],
    ["http://erp:8080", "http://erp:8080/"],
    ["http://example.com", "http://example.com/"],
    ["HTTPS://localhost:8080", "https://localhost:8080/"],
    ["127.0.0.1:443", "http://127.0.0.1:443/"],
    ["[::1]:3000", "http://[::1]:3000/"],
    ["localhost:3000/page", "http://localhost:3000/page"],
    ["test.localhost", "http://test.localhost/"],
    ["localhost.example.org", "https://localhost.example.org/"],
  ])("normalizes %s", (input, url) => {
    expect(browserAddress(input)).toBe(url);
  });

  it.each([
    "",
    " ",
    "a b",
    "//foo",
    "localhost:99999",
    "erp:65536",
    "erp:0",
    "https://erp:0",
    "erp:",
    "ftp:21",
    "http:8080",
    "tel:123",
    "javascript:3000/",
    "mailto:8000",
    "custom://erp:8080",
    "http://",
    "file:///tmp",
    "about:blank",
    "javascript:1",
    "data:text/plain,hi",
    "https://user:pass@example.org",
  ])("rejects %s", (input) => {
    expect(browserAddress(input)).toBeUndefined();
  });
});
