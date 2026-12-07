import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import handler from "../api/gemini-connectivity.mjs";

const sharedSecret = "temporary-connectivity-test-secret-0123456789";
const apiKey = "fixture-private-gemini-api-key";

async function invokeHandler({
  method = "POST",
  authorization = `Bearer ${sharedSecret}`,
  body,
} = {}) {
  const request = {
    method,
    headers: {
      ...(authorization === null ? {} : { authorization }),
      ...(body === undefined ? {} : { "content-length": String(body.length) }),
    },
    ...(body === undefined ? {} : { body }),
  };
  const response = {
    statusCode: null,
    headers: {},
    body: "",
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    end(value) {
      this.body = value;
    },
  };
  await handler(request, response);
  return {
    statusCode: response.statusCode,
    headers: response.headers,
    body: response.body,
    payload: JSON.parse(response.body),
  };
}

async function withEnvironment(callback) {
  const previousSecret = process.env.GEMINI_CONNECTIVITY_TEST_SECRET;
  const previousApiKey = process.env.GEMINI_API_KEY;
  const previousFetch = globalThis.fetch;
  process.env.GEMINI_CONNECTIVITY_TEST_SECRET = sharedSecret;
  process.env.GEMINI_API_KEY = apiKey;
  try {
    return await callback();
  } finally {
    if (previousSecret === undefined) {
      delete process.env.GEMINI_CONNECTIVITY_TEST_SECRET;
    } else {
      process.env.GEMINI_CONNECTIVITY_TEST_SECRET = previousSecret;
    }
    if (previousApiKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = previousApiKey;
    }
    globalThis.fetch = previousFetch;
  }
}

test("sends only the fixed prompt to the configured Gemini Developer API model", async () =>
  withEnvironment(async () => {
    let capturedUrl;
    let capturedOptions;
    globalThis.fetch = async (url, options) => {
      capturedUrl = url;
      capturedOptions = options;
      return new Response("{}", { status: 200 });
    };

    const result = await invokeHandler();
    const requestBody = JSON.parse(capturedOptions.body);

    assert.equal(
      capturedUrl,
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent",
    );
    assert.equal(capturedOptions.method, "POST");
    assert.equal(capturedOptions.headers["x-goog-api-key"], apiKey);
    assert.deepEqual(requestBody, {
      contents: [{ parts: [{ text: "Reply with OK" }] }],
    });
    assert.deepEqual(result.payload, {
      success: true,
      http_status: 200,
      error_category: null,
    });
    assert.equal(result.statusCode, 200);
    assert.equal(result.headers["cache-control"], "no-store");
    assert.equal(result.body.includes(apiKey), false);
  }));

test("returns only a sanitized category for an unsupported-location response", async () =>
  withEnvironment(async () => {
    const privateProviderDetails = "secret fixture and student record";
    globalThis.fetch = async () =>
      Response.json(
        {
          error: {
            code: 400,
            status: "FAILED_PRECONDITION",
            message: "User location is not supported for the API use",
            details: privateProviderDetails,
          },
        },
        { status: 400 },
      );

    const result = await invokeHandler();

    assert.deepEqual(result.payload, {
      success: false,
      http_status: 400,
      error_category: "unsupported_location",
    });
    assert.equal(result.statusCode, 400);
    assert.equal(result.body.includes(privateProviderDetails), false);
    assert.equal(result.body.includes(apiKey), false);
    assert.equal(result.body.includes(sharedSecret), false);
  }));

test("rejects unauthorized and body-bearing requests without calling Gemini", async () =>
  withEnvironment(async () => {
    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      return new Response("{}", { status: 200 });
    };

    const unauthorized = await invokeHandler({ authorization: "Bearer wrong-secret" });
    const withBody = await invokeHandler({ body: "arbitrary prompt or image data" });

    assert.equal(unauthorized.statusCode, 401);
    assert.equal(unauthorized.payload.error_category, "unauthorized");
    assert.equal(withBody.statusCode, 400);
    assert.equal(withBody.payload.error_category, "invalid_request");
    assert.equal(fetchCalled, false);
  }));

test("maps network failures to a safe response without exposing error details", async () =>
  withEnvironment(async () => {
    globalThis.fetch = async () => {
      throw new Error("private network and credential details");
    };

    const result = await invokeHandler();

    assert.deepEqual(result.payload, {
      success: false,
      http_status: 502,
      error_category: "network_error",
    });
    assert.equal(result.body.includes("private network"), false);
    assert.equal(result.body.includes(apiKey), false);
  }));

test("the SPA rewrite uses Vercel's supported API-path exclusion", async () => {
  const vercelConfig = JSON.parse(
    await readFile(new URL("../vercel.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(vercelConfig.rewrites, [
    {
      source: "/:path((?!api/).*)",
      destination: "/index.html",
    },
  ]);
});
