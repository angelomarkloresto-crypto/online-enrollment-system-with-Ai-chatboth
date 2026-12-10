import { timingSafeEqual } from "node:crypto";

const GEMINI_API_BASE_URL =
  "https://generativelanguage.googleapis.com/v1beta/models/";
const REQUEST_TIMEOUT_MS = 55_000;
const MAX_GEMINI_ATTEMPTS = 3;
const GEMINI_RETRY_DELAY_MS = 250;
const GEMINI_RETRY_JITTER_MS = 250;
const MAX_REQUEST_BODY_BYTES = 8 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_GEMINI_RESPONSE_BYTES = 2 * 1024 * 1024;
const IMAGE_PATH_PATTERN =
  /^\/storage\/v1\/object\/sign\/ocr-temp\/pending\/[a-f0-9]{32}\.(jpg|png)$/i;
const PROVIDER_STATUSES = new Set([
  "ABORTED",
  "ALREADY_EXISTS",
  "CANCELLED",
  "DATA_LOSS",
  "DEADLINE_EXCEEDED",
  "FAILED_PRECONDITION",
  "INTERNAL",
  "INVALID_ARGUMENT",
  "NOT_FOUND",
  "OUT_OF_RANGE",
  "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED",
  "UNAUTHENTICATED",
  "UNAVAILABLE",
  "UNIMPLEMENTED",
  "UNKNOWN",
]);
const SAFE_ERROR_MESSAGES = new Map([
  ["api_key_missing", "GEMINI_API_KEY_MISSING"],
  ["authentication_error", "PROXY_AUTHENTICATION_FAILED"],
  ["configuration_error", "OCR_PROXY_CONFIGURATION_ERROR"],
  ["invalid_provider_response", "GEMINI_RESPONSE_INVALID"],
  ["invalid_request", "OCR_REQUEST_INVALID"],
  ["network_error", "UPSTREAM_NETWORK_FAILURE"],
  ["provider_error", "GEMINI_PROVIDER_FAILURE"],
  ["rate_limited", "GEMINI_RATE_LIMITED"],
  ["unsupported_image_format", "OCR_IMAGE_UNSUPPORTED"],
  ["upstream_timeout", "UPSTREAM_REQUEST_TIMEOUT"],
]);
const EXTRACTION_PROMPT = [
  "Read the attached document image. Transcribe all visible text faithfully into recognized_text, preserving headings and table rows in Markdown.",
  "Do not infer, correct, complete, or guess any name, learner number, suffix, or grade. Return null for every absent or unreadable field.",
  "Set image_readable to false and recognized_text to null if the image is not readable enough to transcribe. Otherwise set image_readable to true.",
  "Extract first_name, middle_name, last_name, suffix, and lrn only when directly visible and labeled on the document.",
  "For report cards, average_grade must copy only a visible value explicitly labeled General Average or Average Grade. If both First and Second Semester values are present, use the Second Semester value; otherwise use the First Semester value. Return the grade as a string without a percent sign.",
  "Return only the JSON object required by the response schema.",
].join(" ");
const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    image_readable: {
      type: "BOOLEAN",
      description: "Whether the image text can be read well enough to transcribe.",
    },
    recognized_text: {
      type: "STRING",
      nullable: true,
      description: "Faithful transcription of all readable image text, or null when unreadable.",
    },
    first_name: { type: "STRING", nullable: true },
    middle_name: { type: "STRING", nullable: true },
    last_name: { type: "STRING", nullable: true },
    suffix: { type: "STRING", nullable: true },
    lrn: { type: "STRING", nullable: true },
    average_grade: { type: "STRING", nullable: true },
  },
  required: [
    "image_readable",
    "recognized_text",
    "first_name",
    "middle_name",
    "last_name",
    "suffix",
    "lrn",
    "average_grade",
  ],
};

class ProxyFailure extends Error {
  constructor(
    status,
    category,
    providerCode = null,
    providerStatus = null,
    providerReason = null,
    timeoutKind = null,
    errorMessage = null,
  ) {
    super(category);
    this.status = status;
    this.category = category;
    this.providerCode = providerCode;
    this.providerStatus = providerStatus;
    this.providerReason = providerReason;
    this.timeoutKind = timeoutKind;
    this.errorMessage = errorMessage
      ?? SAFE_ERROR_MESSAGES.get(category)
      ?? "OCR_PROXY_FAILURE";
  }
}

function logGeminiAttempt({
  attempt,
  httpStatus,
  providerStatus,
  startedAt,
  willRetry,
  finalAttemptStatus,
}) {
  console.error(JSON.stringify({
    event: "gemini_ocr_attempt",
    attempt,
    max_attempts: MAX_GEMINI_ATTEMPTS,
    http_status: httpStatus,
    provider_status: providerStatus,
    elapsed_ms: Math.max(0, Date.now() - startedAt),
    will_retry: willRetry,
    retry_count: attempt - 1,
    final_attempt_status: finalAttemptStatus,
  }));
}

function logFinalFailure(failure, retryCount) {
  console.error(JSON.stringify({
    event: "gemini_ocr_final_failure",
    category: failure.category,
    retry_count: retryCount,
    final_attempt_status: failure.providerStatus ?? failure.category,
  }));
}

function send(response, failure) {
  response.statusCode = failure.status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.end(JSON.stringify({
    success: false,
    http_status: failure.status,
    error_category: failure.category,
    error_message: failure.errorMessage,
    timeout_kind: failure.timeoutKind,
    provider_code: failure.providerCode,
    provider_status: failure.providerStatus,
    provider_reason: failure.providerReason,
  }));
}

function sendSuccess(response, candidates) {
  response.statusCode = 200;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.end(JSON.stringify({ candidates }));
}

function isAuthorized(request, secret) {
  const authorization = request.headers.authorization;
  if (typeof authorization !== "string"
    || authorization.length !== secret.length + 7
    || !authorization.startsWith("Bearer ")) {
    return false;
  }
  const expected = Buffer.from(secret, "utf8");
  const provided = Buffer.from(authorization.slice(7), "utf8");
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

function readRequestBody(request) {
  const contentType = request.headers["content-type"];
  if (typeof contentType !== "string"
    || contentType.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new ProxyFailure(400, "invalid_request");
  }

  const contentLength = request.headers["content-length"];
  if (contentLength !== undefined) {
    const parsedLength = Number(contentLength);
    if (!Number.isSafeInteger(parsedLength)
      || parsedLength < 1) {
      throw new ProxyFailure(400, "invalid_request");
    }
    if (parsedLength > MAX_REQUEST_BODY_BYTES) {
      throw new ProxyFailure(413, "invalid_request");
    }
  }

  let body = request.body;
  if (Buffer.isBuffer(body) || typeof body === "string") {
    if (Buffer.byteLength(body) > MAX_REQUEST_BODY_BYTES) {
      throw new ProxyFailure(413, "invalid_request");
    }
    try {
      body = JSON.parse(body.toString());
    } catch {
      throw new ProxyFailure(400, "invalid_request");
    }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ProxyFailure(400, "invalid_request");
  }

  let serializedBody;
  try {
    serializedBody = JSON.stringify(body);
  } catch {
    throw new ProxyFailure(400, "invalid_request");
  }
  if (Buffer.byteLength(serializedBody) > MAX_REQUEST_BODY_BYTES) {
    throw new ProxyFailure(413, "invalid_request");
  }
  if (Object.keys(body).length !== 2
    || typeof body.image_url !== "string"
    || typeof body.model !== "string"
    || !/^[A-Za-z0-9._-]{1,128}$/.test(body.model)) {
    throw new ProxyFailure(400, "invalid_request");
  }
  return body;
}

function validateStorageUrl(imageUrl, projectUrl) {
  let image;
  let project;
  try {
    image = new URL(imageUrl);
    project = new URL(projectUrl);
  } catch {
    throw new ProxyFailure(400, "invalid_request");
  }
  if (project.protocol !== "https:"
    || project.username !== ""
    || project.password !== ""
    || project.search !== ""
    || project.hash !== ""
    || !["", "/"].includes(project.pathname)
    || image.protocol !== "https:"
    || image.origin !== project.origin
    || image.username !== ""
    || image.password !== ""
    || image.hash !== ""
    || !IMAGE_PATH_PATTERN.test(image.pathname)
    || [...image.searchParams.keys()].length !== 1
    || !image.searchParams.has("token")
    || (image.searchParams.get("token") ?? "").length === 0
    || (image.searchParams.get("token") ?? "").length > 8192) {
    throw new ProxyFailure(400, "invalid_request");
  }
  return {
    url: image,
    extension: image.pathname.toLowerCase().endsWith(".png") ? "png" : "jpg",
  };
}

async function readResponseBytes(
  response,
  maxBytes,
  controller,
  tooLargeFailure = new ProxyFailure(413, "unsupported_image_format"),
) {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const parsedLength = Number(contentLength);
    if (!Number.isSafeInteger(parsedLength) || parsedLength < 0) {
      throw new ProxyFailure(502, "invalid_provider_response");
    }
    if (parsedLength > maxBytes) {
      throw tooLargeFailure;
    }
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    throw new ProxyFailure(502, "invalid_provider_response");
  }

  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      let abortListener;
      const readPromise = reader.read();
      const abortPromise = new Promise((resolve, reject) => {
        abortListener = () => reject(new ProxyFailure(
          504,
          "upstream_timeout",
          null,
          null,
          null,
          "request_timeout",
        ));
        if (controller.signal.aborted) {
          abortListener();
        } else {
          controller.signal.addEventListener("abort", abortListener, { once: true });
        }
      });
      let result;
      try {
        result = await Promise.race([readPromise, abortPromise]);
      } finally {
        controller.signal.removeEventListener("abort", abortListener);
      }
      const { done, value } = result;
      if (controller.signal.aborted) {
        throw new ProxyFailure(
          504,
          "upstream_timeout",
          null,
          null,
          null,
          "request_timeout",
        );
      }
      if (done) {
        break;
      }
      if (!(value instanceof Uint8Array)) {
        throw new ProxyFailure(502, "invalid_provider_response");
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        void reader.cancel().catch(() => {});
        throw tooLargeFailure;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      void reader.cancel().catch(() => {});
    }
  }

  return Buffer.concat(chunks, totalBytes);
}

function isValidImage(bytes, mimeType, extension) {
  if (bytes.length === 0) {
    return false;
  }
  if (mimeType === "image/jpeg" && extension === "jpg") {
    return bytes.length >= 3
      && bytes[0] === 0xff
      && bytes[1] === 0xd8
      && bytes[2] === 0xff;
  }
  return mimeType === "image/png"
    && extension === "png"
    && bytes.length >= 8
    && bytes.subarray(0, 8).equals(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
}

function getProviderDiagnostics(response, body) {
  const error = body && typeof body === "object" ? body.error : null;
  const rawStatus = typeof error?.status === "string" ? error.status : "";
  const providerStatus = PROVIDER_STATUSES.has(rawStatus) ? rawStatus : null;
  const rawCode = error?.code;
  const providerCode = Number.isInteger(rawCode)
    && rawCode >= 100
    && rawCode <= 599
      ? rawCode
      : response.status;
  let providerReason = null;
  if (providerStatus === "FAILED_PRECONDITION") {
    const message = typeof error?.message === "string"
      ? error.message.trim().replace(/\s+/g, " ").replace(/[.!?]+$/, "").toLowerCase()
      : "";
    providerReason = message === "user location is not supported for the api use"
      ? "unsupported_location"
      : "precondition_unclassified";
  }

  let category = "invalid_request";
  let status = response.status;
  if (response.status === 401
    || response.status === 403
    || providerStatus === "UNAUTHENTICATED"
    || providerStatus === "PERMISSION_DENIED") {
    category = "authentication_error";
  } else if (response.status === 429 || providerStatus === "RESOURCE_EXHAUSTED") {
    category = "rate_limited";
  } else if (response.status === 408 || response.status === 504) {
    category = "upstream_timeout";
  } else if (response.status >= 500) {
    category = "provider_error";
  }
  if (category === "upstream_timeout") {
    status = 504;
  }

  return new ProxyFailure(
    status,
    category,
    providerCode,
    providerStatus,
    providerReason,
    category === "upstream_timeout" ? "request_timeout" : null,
  );
}

async function readGeminiResponse(response, controller) {
  let bytes;
  try {
    bytes = await readResponseBytes(
      response,
      MAX_GEMINI_RESPONSE_BYTES,
      controller,
      new ProxyFailure(502, "invalid_provider_response"),
    );
  } catch (error) {
    if (error instanceof ProxyFailure) {
      throw error;
    }
    if (controller.signal.aborted) {
      throw new ProxyFailure(
        504,
        "upstream_timeout",
        null,
        null,
        null,
        "request_timeout",
      );
    }
    throw new ProxyFailure(502, "invalid_provider_response");
  }
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new ProxyFailure(502, "invalid_provider_response");
  }
}

function waitForRetry(delayMs, signal) {
  return new Promise((resolve, reject) => {
    let timer;
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new ProxyFailure(
        504,
        "upstream_timeout",
        null,
        null,
        null,
        "request_timeout",
      ));
    };

    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, delayMs);
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function parseRetryDelayMs(value) {
  if (typeof value === "string") {
    const seconds = /^([0-9]+(?:\.[0-9]+)?)s$/.exec(value.trim());
    if (seconds) {
      return Math.min(
        REQUEST_TIMEOUT_MS,
        Math.ceil(Number(seconds[1]) * 1_000),
      );
    }
  }
  if (value && typeof value === "object") {
    const seconds = Number(value.seconds);
    const nanos = Number(value.nanos);
    if (Number.isFinite(seconds) && seconds >= 0
      && Number.isFinite(nanos) && nanos >= 0) {
      return Math.min(
        REQUEST_TIMEOUT_MS,
        Math.ceil(seconds * 1_000 + nanos / 1_000_000),
      );
    }
  }
  return null;
}

function getProviderRetryDelayMs(response, providerBody) {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(REQUEST_TIMEOUT_MS, Math.ceil(seconds * 1_000));
    }
    const retryDate = Date.parse(retryAfter);
    if (Number.isFinite(retryDate)) {
      return Math.min(
        REQUEST_TIMEOUT_MS,
        Math.max(0, retryDate - Date.now()),
      );
    }
  }

  const error = providerBody && typeof providerBody === "object"
    ? providerBody.error
    : null;
  const details = Array.isArray(error?.details) ? error.details : [];
  for (const detail of details) {
    const retryDelay = parseRetryDelayMs(detail?.retryDelay);
    if (retryDelay !== null) {
      return retryDelay;
    }
  }
  return parseRetryDelayMs(error?.retryDelay);
}

function getRetryDelayMs(attempt, response, providerBody) {
  const exponentialDelay =
    GEMINI_RETRY_DELAY_MS * (2 ** (attempt - 1));
  const jitter = Math.floor(Math.random() * (GEMINI_RETRY_JITTER_MS + 1));
  const providerDelay = getProviderRetryDelayMs(response, providerBody);
  return Math.min(
    REQUEST_TIMEOUT_MS,
    Math.max(exponentialDelay + jitter, providerDelay ?? 0),
  );
}

function isRetryableProviderFailure(response, providerFailure) {
  return (
    response.status === 503
    && providerFailure.providerStatus === "UNAVAILABLE"
  ) || (
    response.status === 429
    && providerFailure.providerStatus === "RESOURCE_EXHAUSTED"
  ) || (
    (response.status === 408 || response.status === 504)
    && providerFailure.providerStatus === "DEADLINE_EXCEEDED"
  );
}

function extractCandidates(providerBody) {
  const candidate = providerBody?.candidates?.[0];
  if (!candidate
    || (candidate.finishReason && candidate.finishReason !== "STOP")
    || !Array.isArray(candidate.content?.parts)
    || !candidate.content.parts.some(
      (part) => part?.thought !== true && typeof part?.text === "string",
    )) {
    throw new ProxyFailure(502, "invalid_provider_response");
  }
  return [candidate];
}

export default async function handler(request, response) {
  if (request.method !== "POST") {
    send(response, new ProxyFailure(405, "invalid_request"));
    return;
  }

  const secret = process.env.GEMINI_OCR_PROXY_SECRET;
  if (typeof secret !== "string"
    || !/^[A-Za-z0-9._~-]{32,256}$/.test(secret)) {
    send(response, new ProxyFailure(
      503,
      "configuration_error",
      null,
      null,
      null,
      null,
      "PROXY_SECRET_MISSING_OR_INVALID",
    ));
    return;
  }
  if (!isAuthorized(request, secret)) {
    send(response, new ProxyFailure(401, "authentication_error"));
    return;
  }

  if (Object.keys(request.query ?? {}).length !== 0) {
    send(response, new ProxyFailure(400, "invalid_request"));
    return;
  }

  let requestBody;
  let geminiAttemptCount = 0;
  try {
    requestBody = readRequestBody(request);
  } catch (error) {
    send(response, error instanceof ProxyFailure
      ? error
      : new ProxyFailure(400, "invalid_request"));
    return;
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (typeof apiKey !== "string" || apiKey.length === 0) {
    send(response, new ProxyFailure(
      503,
      "api_key_missing",
      null,
      null,
      null,
      null,
      "GEMINI_API_KEY_MISSING",
    ));
    return;
  }
  const supabaseUrl = process.env.SUPABASE_URL;
  if (typeof supabaseUrl !== "string" || supabaseUrl.length === 0) {
    send(response, new ProxyFailure(
      503,
      "configuration_error",
      null,
      null,
      null,
      null,
      "SUPABASE_URL_MISSING",
    ));
    return;
  }

  let storageImage;
  try {
    storageImage = validateStorageUrl(requestBody.image_url, supabaseUrl);
  } catch (error) {
    send(response, error instanceof ProxyFailure
      ? error
      : new ProxyFailure(400, "invalid_request"));
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    let imageResponse;
    try {
      imageResponse = await fetch(storageImage.url, {
        method: "GET",
        redirect: "error",
        signal: controller.signal,
      });
    } catch {
      if (controller.signal.aborted) {
        throw new ProxyFailure(
          504,
          "upstream_timeout",
          null,
          null,
          null,
          "request_timeout",
        );
      }
      throw new ProxyFailure(502, "network_error");
    }
    if (!imageResponse.ok) {
      throw new ProxyFailure(400, "invalid_request");
    }
    const mimeType = imageResponse.headers.get("content-type")
      ?.split(";")[0]
      .trim()
      .toLowerCase();
    const expectedMimeType = storageImage.extension === "png"
      ? "image/png"
      : "image/jpeg";
    if (mimeType !== expectedMimeType) {
      throw new ProxyFailure(400, "unsupported_image_format");
    }
    const imageBytes = await readResponseBytes(
      imageResponse,
      MAX_IMAGE_BYTES,
      controller,
    );
    if (!isValidImage(imageBytes, mimeType, storageImage.extension)) {
      throw new ProxyFailure(400, "unsupported_image_format");
    }

    const geminiUrl =
      `${GEMINI_API_BASE_URL}${encodeURIComponent(requestBody.model)}:generateContent`;
    const geminiRequest = {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{
          parts: [
            { text: EXTRACTION_PROMPT },
            {
              inlineData: {
                mimeType,
                data: imageBytes.toString("base64"),
              },
            },
          ],
        }],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: RESPONSE_SCHEMA,
          maxOutputTokens: 8192,
        },
      }),
      signal: controller.signal,
    };

    for (let attempt = 1; attempt <= MAX_GEMINI_ATTEMPTS; attempt++) {
      geminiAttemptCount = attempt;
      const attemptStartedAt = Date.now();
      let geminiResponse;
      try {
        geminiResponse = await fetch(geminiUrl, geminiRequest);
      } catch {
        logGeminiAttempt({
          attempt,
          httpStatus: null,
          providerStatus: null,
          startedAt: attemptStartedAt,
          willRetry: false,
          finalAttemptStatus: "network_error",
        });
        if (controller.signal.aborted) {
          throw new ProxyFailure(
            504,
            "upstream_timeout",
            null,
            null,
            null,
            "request_timeout",
          );
        }
        throw new ProxyFailure(502, "network_error");
      }

      if (geminiResponse.ok) {
        let candidates;
        try {
          const providerBody = await readGeminiResponse(geminiResponse, controller);
          candidates = extractCandidates(providerBody);
        } catch (error) {
          logGeminiAttempt({
            attempt,
            httpStatus: geminiResponse.status,
            providerStatus: null,
            startedAt: attemptStartedAt,
            willRetry: false,
            finalAttemptStatus: "invalid_provider_response",
          });
          throw error;
        }
        logGeminiAttempt({
          attempt,
          httpStatus: geminiResponse.status,
          providerStatus: null,
          startedAt: attemptStartedAt,
          willRetry: false,
          finalAttemptStatus: geminiResponse.status,
        });
        sendSuccess(response, candidates);
        return;
      }

      let providerErrorBody = null;
      try {
        providerErrorBody = await readGeminiResponse(geminiResponse, controller);
      } catch {
        if (controller.signal.aborted) {
          logGeminiAttempt({
            attempt,
            httpStatus: geminiResponse.status,
            providerStatus: null,
            startedAt: attemptStartedAt,
            willRetry: false,
            finalAttemptStatus: "upstream_timeout",
          });
          throw new ProxyFailure(
            504,
            "upstream_timeout",
            null,
            null,
            null,
            "request_timeout",
          );
        }
      }

      const providerFailure = getProviderDiagnostics(geminiResponse, providerErrorBody);
      const willRetry = isRetryableProviderFailure(
        geminiResponse,
        providerFailure,
      )
        && attempt < MAX_GEMINI_ATTEMPTS;
      logGeminiAttempt({
        attempt,
        httpStatus: geminiResponse.status,
        providerStatus: providerFailure.providerStatus,
        startedAt: attemptStartedAt,
        willRetry,
        finalAttemptStatus: willRetry
          ? null
          : providerFailure.providerStatus ?? geminiResponse.status,
      });
      if (willRetry) {
        await waitForRetry(
          getRetryDelayMs(attempt, geminiResponse, providerErrorBody),
          controller.signal,
        );
        continue;
      }
      throw providerFailure;
    }
  } catch (error) {
    let failure;
    if (error instanceof ProxyFailure) {
      failure = error;
    } else if (controller.signal.aborted) {
      failure = new ProxyFailure(
        504,
        "upstream_timeout",
        null,
        null,
        null,
        "request_timeout",
      );
    } else {
      failure = new ProxyFailure(502, "network_error");
    }
    logFinalFailure(failure, Math.max(0, geminiAttemptCount - 1));
    send(response, failure);
  } finally {
    clearTimeout(timeout);
  }
}
