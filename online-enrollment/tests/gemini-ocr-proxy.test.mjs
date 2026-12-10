import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import handler from "../api/gemini-ocr-proxy.mjs";

const secret = "fixture-gemini-ocr-proxy-secret-0123456789";
const apiKey = "fixture-private-gemini-api-key";
const projectUrl = "https://project-ref.supabase.co";
const imageUrl =
  `${projectUrl}/storage/v1/object/sign/ocr-temp/pending/0123456789abcdef0123456789abcdef.png?token=private-signed-token`;
const model = "gemini-3.1-flash-lite";
const imageBytes = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
]);
const recognizedText =
  "Fictional student: Sample Learner\nGeneral Average: 90";

function makeRequest({
  method = "POST",
  authorization = `Bearer ${secret}`,
  body = { image_url: imageUrl, model },
  contentType = "application/json",
  contentLength = null,
  query = {},
} = {}) {
  const headers = {};
  if (authorization !== null) headers.authorization = authorization;
  if (contentType !== null) headers["content-type"] = contentType;
  if (contentLength !== null) {
    headers["content-length"] = String(contentLength);
  } else if (body !== undefined) {
    headers["content-length"] = String(Buffer.byteLength(JSON.stringify(body)));
  }
  return {
    method,
    headers,
    query,
    body,
  };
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

async function invoke(options) {
  const response = makeResponseRecorder();
  await handler(makeRequest(options), response);
  return {
    statusCode: response.statusCode,
    headers: response.headers,
    body: response.body,
    payload: JSON.parse(response.body),
  };
}

async function withEnvironment(callback) {
  const previous = {
    secret: process.env.GEMINI_OCR_PROXY_SECRET,
    apiKey: process.env.GEMINI_API_KEY,
    supabaseUrl: process.env.SUPABASE_URL,
    fetch: globalThis.fetch,
    consoleError: console.error,
  };
  process.env.GEMINI_OCR_PROXY_SECRET = secret;
  process.env.GEMINI_API_KEY = apiKey;
  process.env.SUPABASE_URL = projectUrl;
  console.error = () => {};
  try {
    return await callback();
  } finally {
    for (const [key, value] of [
      ["GEMINI_OCR_PROXY_SECRET", previous.secret],
      ["GEMINI_API_KEY", previous.apiKey],
      ["SUPABASE_URL", previous.supabaseUrl],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    globalThis.fetch = previous.fetch;
    console.error = previous.consoleError;
  }
}

function storageResponse({
  bytes = imageBytes,
  mimeType = "image/png",
  status = 200,
  headers = {},
} = {}) {
  return new Response(bytes, {
    status,
    headers: {
      "content-type": mimeType,
      "content-length": String(bytes.length),
      ...headers,
    },
  });
}

function geminiResponse({
  status = 200,
  body = {
    candidates: [{
      content: { parts: [{ text: JSON.stringify({
        image_readable: true,
        recognized_text: recognizedText,
        first_name: "Sample",
        middle_name: null,
        last_name: "Learner",
        suffix: null,
        lrn: null,
        average_grade: "90",
      }) }] },
      finishReason: "STOP",
    }],
  },
} = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function assertDiagnosticsDoNotContainSensitiveData(diagnostics) {
  const serialized = JSON.stringify(diagnostics);
  for (const sensitiveValue of [
    apiKey,
    secret,
    imageUrl,
    imageBytes.toString("base64"),
    recognizedText,
    "private-signed-token",
    "Sample Learner",
  ]) {
    assert.equal(serialized.includes(sensitiveValue), false);
  }
}

async function withMockTimers(callback) {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const timers = new Map();
  const cleared = [];
  let nextId = 0;
  globalThis.setTimeout = (callback, delay) => {
    const id = ++nextId;
    timers.set(id, { callback, delay });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    cleared.push(id);
    timers.delete(id);
  };
  try {
    return await callback({ timers, cleared });
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
}

test("reads the runtime Gemini key and sends the existing OCR schema to Gemini", async () =>
  withEnvironment(async () => {
    const calls = [];
    globalThis.fetch = async (url, options) => {
      calls.push({ url: String(url), options });
      if (String(url) === imageUrl) return storageResponse();
      return geminiResponse();
    };

    const result = await invoke();
    assert.equal(result.statusCode, 200, result.body);
    assert.deepEqual(result.payload.candidates[0].finishReason, "STOP");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, imageUrl);
    assert.equal(calls[0].options.method, "GET");
    assert.equal(calls[0].options.redirect, "error");
    assert.equal(calls[1].url,
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent");
    assert.equal(calls[1].options.method, "POST");
    assert.equal(calls[1].options.headers["x-goog-api-key"], apiKey);

    const requestBody = JSON.parse(calls[1].options.body);
    const [promptPart, imagePart] = requestBody.contents[0].parts;
    assert.match(promptPart.text, /transcribe all visible text faithfully/i);
    assert.equal(imagePart.inlineData.mimeType, "image/png");
    assert.deepEqual(
      Buffer.from(imagePart.inlineData.data, "base64"),
      imageBytes,
    );
    assert.equal(requestBody.generationConfig.responseMimeType, "application/json");
    assert.deepEqual(requestBody.generationConfig.responseSchema.required, [
      "image_readable",
      "recognized_text",
      "first_name",
      "middle_name",
      "last_name",
      "suffix",
      "lrn",
      "average_grade",
    ]);
    assert.equal(calls[1].options.body.includes(imageUrl), false);
    assert.equal(result.body.includes(secret), false);
    assert.equal(result.body.includes(apiKey), false);
    assert.equal(result.body.includes(imageUrl), false);
  }));

test("rejects unauthorized and malformed proxy requests without fetching", async () =>
  withEnvironment(async () => {
    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      return storageResponse();
    };

    const unauthorized = await invoke({ authorization: "Bearer wrong-secret" });
    const noBody = await invoke({ body: null });
    const arbitraryPrompt = await invoke({
      body: { image_url: imageUrl, model, prompt: "read student records" },
    });
    const wrongOrigin = await invoke({
      body: {
        image_url: imageUrl.replace(projectUrl, "https://attacker.example"),
        model,
      },
    });
    const queryParameters = await invoke({ query: { mode: "image" } });
    const nonJson = await invoke({ contentType: "text/plain" });
    const bodyTooLarge = await invoke({ contentLength: 9000 });

    assert.equal(unauthorized.statusCode, 401);
    assert.equal(unauthorized.payload.error_category, "authentication_error");
    for (const result of [noBody, arbitraryPrompt, wrongOrigin, queryParameters, nonJson]) {
      assert.equal(result.statusCode, 400, result.body);
      assert.equal(result.payload.error_category, "invalid_request");
    }
    assert.equal(bodyTooLarge.statusCode, 413);
    assert.equal(fetchCalled, false);
  }));

test("maps an expired signed image reference to a safe client error", async () =>
  withEnvironment(async () => {
    const rawStorageError = `signed token ${secret} report data ${recognizedText}`;
    globalThis.fetch = async () => new Response(rawStorageError, {
      status: 403,
      headers: { "content-type": "text/plain" },
    });

    const result = await invoke();
    assert.equal(result.statusCode, 400);
    assert.equal(result.payload.error_category, "invalid_request");
    assert.equal(result.body.includes(rawStorageError), false);
    assert.equal(result.body.includes(imageUrl), false);
    assert.equal(result.body.includes(secret), false);
    assert.equal(result.body.includes(apiKey), false);
  }));

test("enforces the image byte limit while streaming and rejects a MIME mismatch", async () =>
  withEnvironment(async () => {
    const oversizedImage = new Uint8Array(10 * 1024 * 1024 + 1);
    oversizedImage.set(imageBytes);
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      if (fetchCalls === 1) {
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(oversizedImage);
            controller.close();
          },
        }), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      return storageResponse({ mimeType: "image/jpeg" });
    };

    const tooLarge = await invoke();
    const wrongMime = await invoke({
      body: {
        image_url: imageUrl.replace(".png?token=", ".jpg?token="),
        model,
      },
    });
    assert.equal(tooLarge.statusCode, 413);
    assert.equal(tooLarge.payload.error_category, "unsupported_image_format");
    assert.equal(wrongMime.statusCode, 400);
    assert.equal(wrongMime.payload.error_category, "unsupported_image_format");
    assert.equal(fetchCalls, 2);
  }));

test("sanitizes Gemini unsupported-location, 403, and 429 provider failures", async () =>
  withEnvironment(async () => {
    const rawMessage =
      `private student name ${recognizedText}; ${apiKey}; ${secret}`;
    const cases = [
      {
        status: 400,
        providerStatus: "FAILED_PRECONDITION",
        message: "User location is not supported for the API use",
        category: "invalid_request",
        reason: "unsupported_location",
        expectedGeminiCalls: 1,
      },
      {
        status: 403,
        providerStatus: "PERMISSION_DENIED",
        message: rawMessage,
        category: "authentication_error",
        reason: null,
        expectedGeminiCalls: 1,
      },
      {
        status: 429,
        providerStatus: "RESOURCE_EXHAUSTED",
        message: rawMessage,
        category: "rate_limited",
        reason: null,
        expectedGeminiCalls: 3,
      },
    ];

    for (const providerCase of cases) {
      let fetchCalls = 0;
      globalThis.fetch = async () => {
        fetchCalls++;
        if (fetchCalls === 1) return storageResponse();
        return geminiResponse({
          status: providerCase.status,
          body: {
            error: {
              code: providerCase.status,
              status: providerCase.providerStatus,
              message: providerCase.message,
              details: [{ private: rawMessage }],
            },
          },
        });
      };

      const result = await invoke();
      assert.equal(result.statusCode, providerCase.status);
      assert.equal(result.payload.error_category, providerCase.category);
      assert.equal(result.payload.provider_code, providerCase.status);
      assert.equal(result.payload.provider_status, providerCase.providerStatus);
      assert.equal(result.payload.provider_reason, providerCase.reason);
      assert.equal(fetchCalls - 1, providerCase.expectedGeminiCalls);
      assert.equal(result.body.includes(rawMessage), false);
      assert.equal(result.body.includes(apiKey), false);
      assert.equal(result.body.includes(secret), false);
      assert.equal(result.body.includes(imageUrl), false);
    }
  }));

test("retries a Gemini 503 UNAVAILABLE and then returns the OCR result", async () =>
  withEnvironment(async () => {
    const originalSetTimeout = globalThis.setTimeout;
    const originalConsoleError = console.error;
    const originalMathRandom = Math.random;
    const observedDelays = [];
    const diagnostics = [];
    globalThis.setTimeout = (callback, delay, ...args) => {
      observedDelays.push(delay);
      return originalSetTimeout(callback, delay, ...args);
    };
    Math.random = () => 0.5;
    console.error = (entry) => diagnostics.push(JSON.parse(entry));
    let storageCalls = 0;
    let geminiCalls = 0;
    const rawProviderMessage =
      `temporary overload ${apiKey} ${secret} ${recognizedText}`;
    globalThis.fetch = async (url) => {
      if (String(url) === imageUrl) {
        storageCalls++;
        return storageResponse();
      }
      geminiCalls++;
      if (geminiCalls === 1) {
        return geminiResponse({
          status: 503,
          body: {
            error: {
              code: 503,
              status: "UNAVAILABLE",
              message: rawProviderMessage,
              details: [{ retryDelay: "0.4s" }],
            },
          },
        });
      }
      return geminiResponse();
    };

    try {
      const result = await invoke();
      assert.equal(result.statusCode, 200);
      assert.equal(result.payload.candidates[0].finishReason, "STOP");
      assert.equal(storageCalls, 1);
      assert.equal(geminiCalls, 2);
      assert.equal(observedDelays.filter((delay) => delay === 400).length, 1);
      const attempts = diagnostics.filter(
        (entry) => entry.event === "gemini_ocr_attempt",
      );
      assert.equal(attempts.length, 2);
      assert.deepEqual(
        attempts.map((entry) => [
          entry.attempt,
          entry.max_attempts,
          entry.http_status,
          entry.provider_status,
          entry.will_retry,
          entry.retry_count,
          entry.final_attempt_status,
        ]),
        [
          [1, 3, 503, "UNAVAILABLE", true, 0, null],
          [2, 3, 200, null, false, 1, 200],
        ],
      );
      assert.ok(attempts.every(
        (entry) => Number.isFinite(entry.elapsed_ms) && entry.elapsed_ms >= 0,
      ));
      assert.equal(
        diagnostics.some((entry) => entry.event === "gemini_ocr_final_failure"),
        false,
      );
      assertDiagnosticsDoNotContainSensitiveData(diagnostics);
      assert.equal(result.body.includes(rawProviderMessage), false);
      assert.equal(result.body.includes(apiKey), false);
      assert.equal(result.body.includes(secret), false);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      console.error = originalConsoleError;
      Math.random = originalMathRandom;
    }
  }));

test("retries twice after consecutive Gemini 503 UNAVAILABLE responses", async () =>
  withEnvironment(async () => {
    const originalSetTimeout = globalThis.setTimeout;
    const originalMathRandom = Math.random;
    const observedDelays = [];
    globalThis.setTimeout = (callback, delay, ...args) => {
      observedDelays.push(delay);
      return originalSetTimeout(callback, delay, ...args);
    };
    Math.random = () => 0.5;
    let geminiCalls = 0;
    globalThis.fetch = async (url) => {
      if (String(url) === imageUrl) return storageResponse();
      geminiCalls++;
      if (geminiCalls < 3) {
        return geminiResponse({
          status: 503,
          body: {
            error: {
              code: 503,
              status: "UNAVAILABLE",
              message: "temporarily unavailable",
            },
          },
        });
      }
      return geminiResponse();
    };

    try {
      const result = await invoke();
      assert.equal(result.statusCode, 200);
      assert.equal(geminiCalls, 3);
      assert.deepEqual(
        observedDelays.filter((delay) => delay === 375 || delay === 625),
        [375, 625],
      );
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      Math.random = originalMathRandom;
    }
  }));

test("logs sanitized diagnostics for exhausted Gemini 503 UNAVAILABLE attempts", async () =>
  withEnvironment(async () => {
    const diagnostics = [];
    const originalConsoleError = console.error;
    const originalMathRandom = Math.random;
    console.error = (entry) => diagnostics.push(JSON.parse(entry));
    Math.random = () => 0.5;
    let geminiCalls = 0;
    globalThis.fetch = async (url) => {
      if (String(url) === imageUrl) return storageResponse();
      geminiCalls++;
      return geminiResponse({
        status: 503,
        body: {
          error: {
            code: 503,
            status: "UNAVAILABLE",
            message: `temporary ${secret} ${apiKey} ${recognizedText}`,
          },
        },
      });
    };

    try {
      const result = await invoke();
      const attempts = diagnostics.filter(
        (entry) => entry.event === "gemini_ocr_attempt",
      );
      const finalFailure = diagnostics.filter(
        (entry) => entry.event === "gemini_ocr_final_failure",
      );

      assert.equal(result.statusCode, 503);
      assert.equal(geminiCalls, 3);
      assert.equal(attempts.length, 3);
      assert.deepEqual(
        attempts.map((entry) => [
          entry.attempt,
          entry.max_attempts,
          entry.http_status,
          entry.provider_status,
          entry.will_retry,
          entry.retry_count,
          entry.final_attempt_status,
        ]),
        [
          [1, 3, 503, "UNAVAILABLE", true, 0, null],
          [2, 3, 503, "UNAVAILABLE", true, 1, null],
          [3, 3, 503, "UNAVAILABLE", false, 2, "UNAVAILABLE"],
        ],
      );
      assert.ok(attempts.every(
        (entry) => Number.isFinite(entry.elapsed_ms) && entry.elapsed_ms >= 0,
      ));
      assert.deepEqual(finalFailure, [{
        event: "gemini_ocr_final_failure",
        category: "provider_error",
        retry_count: 2,
        final_attempt_status: "UNAVAILABLE",
      }]);
      assertDiagnosticsDoNotContainSensitiveData(diagnostics);
      assert.equal(result.body.includes(apiKey), false);
      assert.equal(result.body.includes(secret), false);
    } finally {
      console.error = originalConsoleError;
      Math.random = originalMathRandom;
    }
  }));

test("bounds 503 UNAVAILABLE retries and does not retry other provider or network failures", async () =>
  withEnvironment(async () => {
    const cases = [
      {
        name: "exhausted unavailable",
        fetchGemini: () => geminiResponse({
          status: 503,
          body: {
            error: {
              code: 503,
              status: "UNAVAILABLE",
              message: `temporary ${secret} ${apiKey}`,
            },
          },
        }),
        expectedGeminiCalls: 3,
        expectedStatus: 503,
        expectedCategory: "provider_error",
        expectedProviderStatus: "UNAVAILABLE",
      },
      {
        name: "non-retryable 4xx",
        fetchGemini: () => geminiResponse({
          status: 400,
          body: {
            error: {
              code: 400,
              status: "INVALID_ARGUMENT",
              message: `invalid request ${secret} ${apiKey}`,
            },
          },
        }),
        expectedGeminiCalls: 1,
        expectedStatus: 400,
        expectedCategory: "invalid_request",
        expectedProviderStatus: "INVALID_ARGUMENT",
      },
      {
        name: "non-retryable provider status",
        fetchGemini: () => geminiResponse({
          status: 503,
          body: {
            error: {
              code: 503,
              status: "INTERNAL",
              message: `internal ${secret} ${apiKey}`,
            },
          },
        }),
        expectedGeminiCalls: 1,
        expectedStatus: 503,
        expectedCategory: "provider_error",
        expectedProviderStatus: "INTERNAL",
      },
      {
        name: "network failure",
        fetchGemini: () => {
          throw new Error(`private ${secret} ${apiKey} ${imageUrl}`);
        },
        expectedGeminiCalls: 1,
        expectedStatus: 502,
        expectedCategory: "network_error",
        expectedProviderStatus: null,
      },
    ];

    for (const fixture of cases) {
      let geminiCalls = 0;
      globalThis.fetch = async (url) => {
        if (String(url) === imageUrl) return storageResponse();
        geminiCalls++;
        return fixture.fetchGemini();
      };

      const result = await invoke();
      assert.equal(result.statusCode, fixture.expectedStatus, fixture.name);
      assert.equal(result.payload.error_category, fixture.expectedCategory, fixture.name);
      assert.equal(
        result.payload.provider_status,
        fixture.expectedProviderStatus,
        fixture.name,
      );
      assert.equal(geminiCalls, fixture.expectedGeminiCalls, fixture.name);
      assert.equal(
        result.payload.provider_code,
        fixture.expectedProviderStatus === null ? null : fixture.expectedStatus,
      );
      assert.equal(result.body.includes(secret), false);
      assert.equal(result.body.includes(apiKey), false);
      assert.equal(result.body.includes(imageUrl), false);
    }
  }));

test("keeps the overall request deadline active during retry backoff", async () =>
  withEnvironment(async () =>
    withMockTimers(async ({ timers, cleared }) => {
      const originalMathRandom = Math.random;
      Math.random = () => 0;
      let geminiCalls = 0;
      globalThis.fetch = async (url) => {
        if (String(url) === imageUrl) return storageResponse();
        geminiCalls++;
        return geminiResponse({
          status: 503,
          body: {
            error: {
              code: 503,
              status: "UNAVAILABLE",
              message: "temporarily unavailable",
            },
          },
        });
      };

      try {
        const requestPromise = invoke();
        let retryTimer;
        for (let poll = 0; poll < 100 && !retryTimer; poll++) {
          await new Promise((resolve) => setImmediate(resolve));
          retryTimer = [...timers.entries()]
            .find(([, timer]) => timer.delay === 250);
        }
        assert.ok(retryTimer, "the transient 503 should schedule its bounded backoff");
        const [requestTimerId, requestTimer] = [...timers.entries()]
          .find(([, timer]) => timer.delay === 55_000);
        requestTimer.callback();
        const result = await requestPromise;

        assert.equal(result.statusCode, 504);
        assert.equal(result.payload.error_category, "upstream_timeout");
        assert.equal(geminiCalls, 1);
        assert.equal(cleared.includes(retryTimer[0]), true);
        assert.equal(cleared.includes(requestTimerId), true);
      } finally {
        Math.random = originalMathRandom;
      }
    }),
  ));

test("rejects malformed Gemini responses without returning raw response content", async () =>
  withEnvironment(async () => {
    const privateProviderBody = `malformed ${apiKey} ${secret} ${recognizedText}`;
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      if (fetchCalls === 1) return storageResponse();
      return new Response(privateProviderBody, { status: 200 });
    };

    const result = await invoke();
    assert.equal(result.statusCode, 502);
    assert.equal(result.payload.error_category, "invalid_provider_response");
    assert.equal(result.body.includes(privateProviderBody), false);
    assert.equal(result.body.includes(apiKey), false);
    assert.equal(result.body.includes(secret), false);
    assert.equal(result.body.includes(imageUrl), false);
  }));

test("times out the image download at 55 seconds with a sanitized response", async () =>
  withEnvironment(async () =>
    withMockTimers(async ({ timers, cleared }) => {
      let requestStarted;
      const started = new Promise((resolve) => {
        requestStarted = resolve;
      });
      globalThis.fetch = async (_url, options) => {
        requestStarted();
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener(
            "abort",
            () => reject(new Error(`private image request ${secret} ${imageUrl}`)),
            { once: true },
          );
        });
      };

      const requestPromise = invoke();
      await started;
      const [timerId, timer] = timers.entries().next().value;
      assert.equal(timer.delay, 55_000);
      timer.callback();
      const result = await requestPromise;

      assert.equal(result.statusCode, 504);
      assert.equal(result.payload.error_category, "upstream_timeout");
      assert.equal(result.payload.timeout_kind, "request_timeout");
      assert.equal(cleared.includes(timerId), true);
      assert.equal(result.body.includes(secret), false);
      assert.equal(result.body.includes(imageUrl), false);
    }),
  ));

test("bounds the full image and Gemini request and clears the timeout", async () =>
  withEnvironment(async () =>
    withMockTimers(async ({ timers, cleared }) => {
      let requestStarted;
      const started = new Promise((resolve) => {
        requestStarted = resolve;
      });
      let fetchCalls = 0;
      globalThis.fetch = async (_url, options) => {
        fetchCalls++;
        if (fetchCalls === 1) return storageResponse();
        requestStarted();
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener(
            "abort",
            () => reject(new Error(`private timeout ${secret} ${apiKey}`)),
            { once: true },
          );
        });
      };

      const requestPromise = invoke();
      await started;
      const [timerId, timer] = timers.entries().next().value;
      assert.equal(timer.delay, 55_000);
      timer.callback();
      const result = await requestPromise;

      assert.equal(result.statusCode, 504);
      assert.equal(result.payload.error_category, "upstream_timeout");
      assert.equal(result.payload.timeout_kind, "request_timeout");
      assert.equal(cleared.includes(timerId), true);
      assert.equal(result.body.includes(secret), false);
      assert.equal(result.body.includes(apiKey), false);
      assert.equal(result.body.includes(imageUrl), false);
    }),
  ));

test("keeps the timeout active while reading Gemini's response body", async () =>
  withEnvironment(async () =>
    withMockTimers(async ({ timers, cleared }) => {
      let geminiStarted;
      const started = new Promise((resolve) => {
        geminiStarted = resolve;
      });
      let fetchCalls = 0;
      globalThis.fetch = async () => {
        fetchCalls++;
        if (fetchCalls === 1) return storageResponse();
        geminiStarted();
        return new Response(new ReadableStream({
          start() {},
        }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };

      const requestPromise = invoke();
      await started;
      const [timerId, timer] = timers.entries().next().value;
      assert.equal(timer.delay, 55_000);
      timer.callback();
      const result = await requestPromise;

      assert.equal(result.statusCode, 504);
      assert.equal(result.payload.error_category, "upstream_timeout");
      assert.equal(result.payload.timeout_kind, "request_timeout");
      assert.equal(cleared.includes(timerId), true);
      assert.equal(result.body.includes(secret), false);
      assert.equal(result.body.includes(apiKey), false);
      assert.equal(result.body.includes(imageUrl), false);
    }),
  ));

test("returns configuration errors when the server-side Gemini key is missing", async () =>
  withEnvironment(async () => {
    delete process.env.GEMINI_API_KEY;
    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      return storageResponse();
    };

    const result = await invoke();
    assert.equal(result.statusCode, 503);
    assert.equal(result.payload.error_category, "api_key_missing");
    assert.equal(result.payload.error_message, "GEMINI_API_KEY_MISSING");
    assert.equal(fetchCalled, false);
    assert.equal(result.body.includes(secret), false);
  }));

test("reports the exact missing proxy configuration without exposing credentials", async () =>
  withEnvironment(async () => {
    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      return storageResponse();
    };

    delete process.env.GEMINI_OCR_PROXY_SECRET;
    const missingProxySecret = await invoke();
    process.env.GEMINI_OCR_PROXY_SECRET = "invalid";
    const invalidProxySecret = await invoke();
    process.env.GEMINI_OCR_PROXY_SECRET = secret;

    delete process.env.SUPABASE_URL;
    const missingSupabaseUrl = await invoke();

    for (const result of [missingProxySecret, invalidProxySecret, missingSupabaseUrl]) {
      assert.equal(result.statusCode, 503);
      assert.equal(result.payload.error_category, "configuration_error");
      assert.equal(result.body.includes(secret), false);
      assert.equal(result.body.includes(apiKey), false);
    }
    assert.equal(
      missingProxySecret.payload.error_message,
      "PROXY_SECRET_MISSING_OR_INVALID",
    );
    assert.equal(
      invalidProxySecret.payload.error_message,
      "PROXY_SECRET_MISSING_OR_INVALID",
    );
    assert.equal(missingSupabaseUrl.payload.error_message, "SUPABASE_URL_MISSING");
    assert.equal(fetchCalled, false);
  }));

test("configures the OCR function for 60 seconds and preserves the SPA rewrite", async () => {
  const config = JSON.parse(
    await readFile(new URL("../vercel.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(config.rewrites, [
    {
      source: "/:path((?!api/).*)",
      destination: "/index.html",
    },
  ]);
  assert.deepEqual(config.functions, {
    "api/gemini-ocr-proxy.mjs": { maxDuration: 60 },
  });
});
