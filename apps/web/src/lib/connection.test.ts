import { afterEach, describe, expect, it } from "vitest";
import { checkApiBaseUrl, getApiBaseUrl, getSessionToken, setApiBaseUrl, setSessionToken } from "./connection.ts";

afterEach(() => {
  localStorage.clear();
});

describe("server address", () => {
  it.each([
    ["https://botyard.example.com/", "https://botyard.example.com"],
    ["  HTTP://192.168.1.20:8787  ", "http://192.168.1.20:8787"],
    ["https://example.com/botyard/", "https://example.com/botyard"],
    ["", ""],
  ])("accepts %j", (input, url) => expect(checkApiBaseUrl(input)).toEqual({ url }));

  it.each([
    ["//evil.example.com", /full address/],
    ["evil.example.com", /full address/],
    ["/api", /full address/],
    ["ftp://example.com", /full address/],
    ["javascript:alert(1)", /full address/],
    ["https:///nohost", /full address/],
    ["https://user:pass@example.com", /user name and password/],
    ["https://token@example.com", /user name and password/],
    ["https://example.com/?next=x", /after \? or #/],
  ])("refuses %j", (input, message) => {
    const out = checkApiBaseUrl(input);
    expect("error" in out && out.error).toMatch(message);
  });

  it("refuses to save a bad address and keeps the session", () => {
    setSessionToken("tok");
    expect(() => setApiBaseUrl("//evil.example.com")).toThrow(/full address/);
    expect(getApiBaseUrl()).toBe("");
    expect(getSessionToken()).toBe("tok");
  });

  it("ignores a bad address saved earlier rather than sending the token there", () => {
    localStorage.setItem("botyard.apiBaseUrl", "//evil.example.com");
    expect(getApiBaseUrl()).toBe("");
  });

  it("signs out when the server changes", () => {
    setSessionToken("tok");
    setApiBaseUrl("https://botyard.example.com/");
    expect(getApiBaseUrl()).toBe("https://botyard.example.com");
    expect(getSessionToken()).toBeNull();
  });
});
