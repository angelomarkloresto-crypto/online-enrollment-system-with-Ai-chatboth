import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import test from "node:test";
import handler from "../api/gemini-connectivity.mjs";

const sharedSecret = "temporary-connectivity-test-secret-0123456789";
const apiKey = "fixture-private-gemini-api-key";
const responseFields = [
  "error_category",
  "http_status",
  "provider_code",
  "provider_message",
  "provider_status",
  "success",
];

function makeRequest({
  method = "POST",
  authorization = `Bearer ${sharedSecret}`,
  body,
  transferEncoding,
  streamChunks = [],
  requestStream,
  query = {},
} = {}) {
  const headers = {};
  if (authorization !== null) {
    headers.authorization = authorization;
  }
  if (body !== undefined) {
    headers["content-length"] = String(Buffer.byteLength(body));
  } else if (transferEncoding === undefined) {
    headers["content-length"] = "0";
  }
  if (transferEncoding !== undefined) {
    headers["transfer-encoding"] = transferEncoding;
  }

  const request = requestStream || Readable.from(streamChunks);
  request.method = method;
  request.headers = headers;
  request.query = query;
  if (body !== undefined) {
    request.body = body;
  }
  return request;
}

function makeResponseRecorder() {
  return {
    statusCode: null,
    headers: {},
    body: "",
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    end(body) {
      this.body = body;
    },
  };
}

async function invokeHandler(options) {
  const response = makeResponseRecorder();
  await handler(makeRequest(options), response);
  const payload = JSON.parse(response.body);

  assert.deepEqual(Object.keys(payload).sort(), responseFields);
  assert.equal(response.body.includes(sharedSecret), false);
  assert.equal(response.body.includes(apiKey), false);

  return {
    statusCode: response.statusCode,
    headers: response.headers,
    body: response.body,
    payload,
  };
}

async function withEnvironment(callback, overrides = {}) {
  const previousSecret = process.env.GEMINI_CONNECTIVITY_TEST_SECRET;
  const previousApiKey = process.env.GEMINI_API_KEY;
  const previousFetch = globalThis.fetch;
  const secret = Object.prototype.hasOwnProperty.call(overrides, "secret")
    ? overrides.secret
    : sharedSecret;
  const key = Object.prototype.hasOwnProperty.call(overrides, "apiKey")
    ? overrides.apiKey
    : apiKey;

  if (secret === undefined) {
    delete process.env.GEMINI_CONNECTIVITY_TEST_SECRET;
  } else {
    process.env.GEMINI_CONNECTIVITY_TEST_SECRET = secret;
  }
  if (key === undefined) {
    delete process.env.GEMINI_API_KEY;
  } else {
    process.env.GEMINI_API_KEY = key;
  }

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

function providerResponse(status, error = null) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() {
      return error === null ? {} : { error };
    },
  };
}

async function withMockTimers(callback) {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const timeouts = new Map();
  const cleared = [];
  let nextId = 0;
  globalThis.setTimeout = (callback, delay) => {
    const id = ++nextId;
    timeouts.set(id, { callback, delay });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    cleared.push(id);
    timeouts.delete(id);
  };
  try {
    return await callback({ timeouts, cleared });
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
}

test("sends the fixed prompt and reports Gemini HTTP 200 without exposing credentials", async () =>
  withEnvironment(async () => {
    let capturedUrl;
    let capturedOptions;
    globalThis.fetch = async (url, options) => {
      capturedUrl = url;
      capturedOptions = options;
      return providerResponse(200);
    };

    const result = await invokeHandler();

    assert.equal(
      capturedUrl,
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent",
    );
    assert.equal(capturedOptions.method, "POST");
    assert.equal(capturedOptions.headers["Content-Type"], "application/json");
    assert.equal(capturedOptions.headers["x-goog-api-key"], apiKey);
    assert.deepEqual(JSON.parse(capturedOptions.body), {
      contents: [{ parts: [{ text: "Reply with OK" }] }],
    });
    assert.deepEqual(result.payload, {
      success: true,
      http_status: 200,
      error_category: null,
      provider_code: 200,
      provider_status: null,
      provider_message: null,
    });
  }));

test("sends a bounded synthetic PNG report card in image mode", async () =>
  withEnvironment(async () => {
    let capturedUrl;
    let capturedOptions;
    globalThis.fetch = async (url, options) => {
      capturedUrl = url;
      capturedOptions = options;
      return providerResponse(200);
    };

    const result = await invokeHandler({ query: { mode: "image" } });
    const payload = JSON.parse(capturedOptions.body);
    const [promptPart, imagePart] = payload.contents[0].parts;
    const imageBytes = Buffer.from(imagePart.inlineData.data, "base64");

    assert.equal(result.statusCode, 200);
    assert.equal(
      capturedUrl,
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent",
    );
    assert.equal(capturedOptions.method, "POST");
    assert.match(promptPart.text, /fictional sample report card/i);
    assert.equal(imagePart.inlineData.mimeType, "image/png");
    assert.equal(imageBytes.length > 0, true);
    assert.equal(imageBytes.length <= 32 * 1024, true);
    assert.deepEqual([...imageBytes.subarray(0, 8)], [
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    assert.equal(result.body.includes(imagePart.inlineData.data), false);
  }));

test("sanitizes Gemini provider errors for image mode", async () =>
  withEnvironment(async () => {
    const sensitiveDetails = `private ${apiKey} ${sharedSecret}`;
    globalThis.fetch = async () =>
      providerResponse(400, {
        code: 400,
        status: "FAILED_PRECONDITION",
        message: "User location is not supported for the API use",
        details: sensitiveDetails,
      });

    const result = await invokeHandler({ query: { mode: "image" } });

    assert.equal(result.statusCode, 400);
    assert.equal(result.payload.error_category, "unsupported_location");
    assert.equal(result.payload.provider_code, 400);
    assert.equal(result.payload.provider_status, "FAILED_PRECONDITION");
    assert.equal(result.body.includes(sensitiveDetails), false);
    assert.equal(result.body.includes(apiKey), false);
    assert.equal(result.body.includes(sharedSecret), false);
  }));

test("rejects malformed image-test modes and request bodies", async () =>
  withEnvironment(async () => {
    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      return providerResponse(200);
    };

    const invalidMode = await invokeHandler({
      query: { mode: "image", prompt: "caller-controlled" },
    });
    const withBody = await invokeHandler({
      query: { mode: "image" },
      body: "caller image or prompt",
    });

    assert.equal(invalidMode.statusCode, 400);
    assert.equal(invalidMode.payload.error_category, "invalid_request");
    assert.equal(withBody.statusCode, 400);
    assert.equal(withBody.payload.error_category, "invalid_request");
    assert.equal(fetchCalled, false);
  }));

test("applies the Gemini timeout to image-mode requests", async () =>
  withEnvironment(async () =>
    withMockTimers(async ({ timeouts, cleared }) => {
      let requestStarted;
      const started = new Promise((resolve) => {
        requestStarted = resolve;
      });
      let fetchCalled = false;
      globalThis.fetch = async (_url, options) => {
        fetchCalled = true;
        requestStarted();
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener(
            "abort",
            () => reject(new Error("private timeout detail")),
            { once: true },
          );
        });
      };

      const requestPromise = invokeHandler({ query: { mode: "image" } });
      await started;
      const [timerId, timer] = timeouts.entries().next().value;
      assert.equal(timer.delay, 15_000);
      timer.callback();
      const result = await requestPromise;

      assert.equal(fetchCalled, true);
      assert.equal(result.statusCode, 504);
      assert.equal(result.payload.error_category, "timeout");
      assert.equal(cleared.includes(timerId), true);
      assert.equal(result.body.includes("private timeout detail"), false);
    }),
  ));

test("returns sanitized diagnostics for Gemini unsupported-location HTTP 400", async () =>
  withEnvironment(async () => {
    const privateDetails = `api key ${apiKey}; auth ${sharedSecret}; private input`;
    globalThis.fetch = async () =>
      providerResponse(400, {
        code: 400,
        status: "FAILED_PRECONDITION",
        message: "User location is not supported for the API use",
        details: privateDetails,
      });

    const result = await invokeHandler();

    assert.deepEqual(result.payload, {
      success: false,
      http_status: 400,
      error_category: "unsupported_location",
      provider_code: 400,
      provider_status: "FAILED_PRECONDITION",
      provider_message: "User location is not supported for the API use.",
    });
    assert.equal(result.payload.provider_message.length <= 120, true);
    assert.equal(result.body.includes(privateDetails), false);
  }));

test("classifies Gemini HTTP 403 and 429 with safe provider diagnostics", async () =>
  withEnvironment(async () => {
    const cases = [
      {
        status: 403,
        providerStatus: "PERMISSION_DENIED",
        category: "authentication_error",
        safeMessage: "Gemini API access was denied.",
      },
      {
        status: 429,
        providerStatus: "RESOURCE_EXHAUSTED",
        category: "rate_limited",
        safeMessage: "Gemini rate or quota limit was reached.",
      },
    ];

    for (const testCase of cases) {
      globalThis.fetch = async () =>
        providerResponse(testCase.status, {
          code: testCase.status,
          status: testCase.providerStatus,
          message: `sensitive provider details ${apiKey} ${sharedSecret}`,
        });

      const result = await invokeHandler();

      assert.equal(result.statusCode, testCase.status);
      assert.equal(result.payload.error_category, testCase.category);
      assert.equal(result.payload.provider_code, testCase.status);
      assert.equal(result.payload.provider_status, testCase.providerStatus);
      assert.equal(result.payload.provider_message, testCase.safeMessage);
    }
  }));

test("rejects invalid authentication and request bodies without calling Gemini", async () =>
  withEnvironment(async () => {
    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      return providerResponse(200);
    };

    const unauthorized = await invokeHandler({
      authorization: "Bearer invalid-secret",
    });
    const body = await invokeHandler({ body: "arbitrary prompt or image" });
    const chunkedBody = await invokeHandler({
      transferEncoding: "chunked",
      streamChunks: [Buffer.from("nonempty")],
    });

    assert.equal(unauthorized.statusCode, 401);
    assert.equal(unauthorized.payload.error_category, "unauthorized");
    assert.equal(body.statusCode, 400);
    assert.equal(body.payload.error_category, "invalid_request");
    assert.equal(chunkedBody.statusCode, 400);
    assert.equal(chunkedBody.payload.error_category, "invalid_request");
    assert.equal(fetchCalled, false);
  }));

test("checks empty and nonempty chunked streams without mocked readableLength", async () =>
  withEnvironment(async () => {
    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      return providerResponse(200);
    };

    const result = await invokeHandler({
      transferEncoding: "chunked",
      streamChunks: [],
    });

    assert.equal(result.statusCode, 200);
    assert.equal(result.payload.success, true);
    assert.equal(fetchCalled, true);
  }));

test("returns a bounded safe response for a chunked stream that never ends", async () =>
  withEnvironment(async () =>
    withMockTimers(async ({ timeouts, cleared }) => {
      let fetchCalled = false;
      globalThis.fetch = async () => {
        fetchCalled = true;
        return providerResponse(200);
      };

      const requestPromise = invokeHandler({
        transferEncoding: "chunked",
        requestStream: new Readable({ read() {} }),
      });
      const [timerId, timer] = timeouts.entries().next().value;

      assert.equal(timer.delay, 5_000);
      timer.callback();
      const result = await requestPromise;

      assert.equal(result.statusCode, 408);
      assert.equal(result.payload.error_category, "invalid_request");
      assert.equal(cleared.includes(timerId), true);
      assert.equal(fetchCalled, false);
    }),
  ));

test("clears the body timer and responds safely when the incoming stream errors", async () =>
  withEnvironment(async () =>
    withMockTimers(async ({ cleared }) => {
      const requestStream = new Readable({
        read() {
          this.destroy(new Error(`private stream error ${sharedSecret}`));
        },
      });

      const result = await invokeHandler({
        transferEncoding: "chunked",
        requestStream,
      });

      assert.equal(result.statusCode, 400);
      assert.equal(result.payload.error_category, "invalid_request");
      assert.equal(result.body.includes(sharedSecret), false);
      assert.equal(cleared.length, 1);
    }),
  ));

test("maps network failures and timeouts to distinct safe responses", async () =>
  withEnvironment(async () => {
    globalThis.fetch = async () => {
      throw new Error(`network detail ${apiKey} ${sharedSecret}`);
    };
    const networkFailure = await withMockTimers(async ({ cleared }) => {
      const result = await invokeHandler();
      assert.equal(cleared.length, 1);
      return result;
    });

    await withMockTimers(async ({ timeouts, cleared }) => {
      globalThis.fetch = async (_url, options) => {
        const timer = [...timeouts.values()][0];
        assert.equal(timer.delay, 15_000);
        assert.equal(options.signal.aborted, false);
        return {
          status: 200,
          ok: true,
          async json() {
            assert.equal(cleared.length, 0);
            return { candidates: [] };
          },
        };
      };
      const completed = await invokeHandler();

      assert.equal(completed.statusCode, 200);
      assert.equal(cleared.length, 1);
    });

    assert.equal(networkFailure.statusCode, 502);
    assert.equal(networkFailure.payload.error_category, "network_error");
    assert.equal(networkFailure.payload.provider_code, null);
    assert.equal(networkFailure.body.includes("network detail"), false);
  }));

test("keeps timeout active during response-body reading and clears it on completion", async () =>
  withEnvironment(async () =>
    withMockTimers(async ({ timeouts, cleared }) => {
      let finishBody;
      let bodyReadStarted;
      const bodyStarted = new Promise((resolve) => {
        bodyReadStarted = resolve;
      });
      globalThis.fetch = async (_url, options) => ({
        status: 200,
        ok: true,
        async json() {
          assert.equal([...timeouts.values()][0].delay, 15_000);
          assert.equal(cleared.length, 0);
          assert.equal(options.signal.aborted, false);
          bodyReadStarted();
          return new Promise((resolve) => {
            finishBody = resolve;
          });
        },
      });

      const requestPromise = invokeHandler();
      await bodyStarted;
      assert.equal(cleared.length, 0);
      finishBody({ candidates: [] });
      const result = await requestPromise;

      assert.equal(result.statusCode, 200);
      assert.equal(cleared.length, 1);
    }),
  ));

test("aborts a pending body read at 15 seconds and clears the timer", async () =>
  withEnvironment(async () =>
    withMockTimers(async ({ timeouts, cleared }) => {
      let bodyReadStarted;
      const bodyStarted = new Promise((resolve) => {
        bodyReadStarted = resolve;
      });
      globalThis.fetch = async (_url, options) => ({
        status: 200,
        ok: true,
        async json() {
          bodyReadStarted();
          return new Promise((_resolve, reject) => {
            options.signal.addEventListener(
              "abort",
              () => reject(new Error("private response-body failure")),
              { once: true },
            );
          });
        },
      });

      const requestPromise = invokeHandler();
      await bodyStarted;
      const [timer] = timeouts.values();
      assert.equal(timer.delay, 15_000);
      assert.equal(cleared.length, 0);
      timer.callback();
      const result = await requestPromise;

      assert.equal(result.statusCode, 504);
      assert.equal(result.payload.error_category, "timeout");
      assert.equal(cleared.length, 1);
      assert.equal(result.body.includes("private response-body failure"), false);
    }),
  ));

test("handles malformed or unreadable provider bodies without leaking content", async () =>
  withEnvironment(async () => {
    const privateContent = `private ${apiKey} ${sharedSecret}`;
    globalThis.fetch = async () => ({
      status: 400,
      ok: false,
      async json() {
        throw new Error(privateContent);
      },
    });

    const result = await invokeHandler();
    assert.equal(result.statusCode, 400);
    assert.equal(result.payload.error_category, "provider_error");
    assert.equal(result.payload.provider_code, 400);
    assert.equal(result.payload.provider_status, null);
    assert.equal(result.payload.provider_message, "Gemini returned an error.");
    assert.equal(result.body.includes(privateContent), false);
  }));

test("clears the timeout when a successful provider body is malformed", async () =>
  withEnvironment(async () =>
    withMockTimers(async ({ cleared }) => {
      globalThis.fetch = async () => ({
        status: 200,
        ok: true,
        async json() {
          throw new Error(`malformed body ${apiKey} ${sharedSecret}`);
        },
      });

      const result = await invokeHandler();
      assert.equal(result.statusCode, 502);
      assert.equal(result.payload.error_category, "invalid_provider_response");
      assert.equal(cleared.length, 1);
      assert.equal(result.body.includes(apiKey), false);
      assert.equal(result.body.includes(sharedSecret), false);
    }),
  ));

test("returns configuration errors when either required environment variable is missing", async () => {
  for (const overrides of [{ secret: undefined }, { apiKey: undefined }]) {
    await withEnvironment(
      async () => {
        let fetchCalled = false;
        globalThis.fetch = async () => {
          fetchCalled = true;
          return providerResponse(200);
        };

        const result = await invokeHandler();

        assert.equal(result.statusCode, 503);
        assert.equal(result.payload.error_category, "configuration_error");
        assert.equal(result.payload.provider_code, null);
        assert.equal(fetchCalled, false);
      },
      overrides,
    );
  }
});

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
