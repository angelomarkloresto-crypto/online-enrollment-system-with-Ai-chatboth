import { timingSafeEqual } from "node:crypto";

const GEMINI_URL =
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent";
const PROMPT = "Reply with OK";
const IMAGE_TEST_PROMPT =
  "This is a fictional sample report card. Read the student's name and general average shown. Reply with those two values.";
const REQUEST_TIMEOUT_MS = 15_000;
const REQUEST_BODY_TIMEOUT_MS = 5_000;
const MAX_TEST_IMAGE_BYTES = 32 * 1024;
const SYNTHETIC_REPORT_CARD_BASE64 =
  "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" +
  "AElFTkSuQmCC";
const SYNTHETIC_REPORT_CARD = Buffer.from(
  SYNTHETIC_REPORT_CARD_BASE64,
  "base64",
);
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

function send(
  response,
  status,
  success,
  errorCategory,
  providerCode = null,
  providerStatus = null,
  providerMessage = null,
) {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.end(
    JSON.stringify({
      success,
      http_status: status,
      error_category: errorCategory,
      provider_code: providerCode,
      provider_status: providerStatus,
      provider_message: providerMessage,
    }),
  );
}

function getTestMode(request) {
  const query = request.query;
  if (query === undefined || query === null || Object.keys(query).length === 0) {
    return "text";
  }
  if (Object.keys(query).length === 1 && query.mode === "image") {
    return "image";
  }
  return null;
}

function isValidSyntheticImage() {
  return (
    SYNTHETIC_REPORT_CARD.length > 0 &&
    SYNTHETIC_REPORT_CARD.length <= MAX_TEST_IMAGE_BYTES &&
    SYNTHETIC_REPORT_CARD.subarray(0, 8).equals(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    )
  );
}

async function hasRequestBody(request) {
  const contentLength = request.headers["content-length"];
  if (contentLength !== undefined) {
    const parsedLength = Number(contentLength);
    if (!Number.isFinite(parsedLength) || parsedLength !== 0) {
      return true;
    }
    if (request.headers["transfer-encoding"] === undefined) {
      return false;
    }
  }

  try {
    const body = request.body;
    if (typeof body === "string" || Buffer.isBuffer(body)) {
      if (body.length > 0) {
        return true;
      }
    } else if (body !== undefined && body !== null) {
      return true;
    }
  } catch {
    return true;
  }

  if (request.readableEnded === true) {
    return request.readableLength > 0;
  }

  if (
    typeof request.on === "function" &&
    typeof request.removeListener === "function"
  ) {
    return new Promise((resolve) => {
      let settled = false;
      let timeout;

      const cleanup = (keepErrorHandler = false) => {
        clearTimeout(timeout);
        request.removeListener("data", onData);
        request.removeListener("end", onEnd);
        request.removeListener("aborted", onAborted);
        if (!keepErrorHandler) {
          request.removeListener("error", onError);
        }
      };

      const finish = (result) => {
        if (settled) {
          return;
        }
        settled = true;
        if (result !== false) {
          if (typeof request.pause === "function") {
            request.pause();
          }
        }
        cleanup(result === "timeout" || result === true);
        resolve(result);
      };

      const onData = (chunk) => {
        const hasData =
          (typeof chunk === "string" && chunk.length > 0) ||
          (typeof chunk === "number" && chunk !== 0) ||
          (chunk && typeof chunk.length === "number" && chunk.length > 0);
        if (hasData) {
          finish(true);
        }
      };
      const onEnd = () => finish(false);
      const onAborted = () => finish("error");
      const onError = () => {
        if (settled) {
          request.removeListener("error", onError);
        } else {
          finish("error");
        }
      };

      try {
        timeout = setTimeout(
          () => finish("timeout"),
          REQUEST_BODY_TIMEOUT_MS,
        );
        request.on("data", onData);
        request.on("end", onEnd);
        request.on("aborted", onAborted);
        request.on("error", onError);
        if (typeof request.resume === "function") {
          request.resume();
        } else {
          finish("error");
        }
      } catch {
        finish("error");
      }
    });
  }

  const readableLength = request.readableLength;
  if (typeof readableLength === "number") {
    return readableLength > 0;
  }
  return request.headers["transfer-encoding"] !== undefined;
}

function isAuthorized(request, secret) {
  const authorization = request.headers.authorization;
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) {
    return false;
  }

  const expected = Buffer.from(secret, "utf8");
  const provided = Buffer.from(authorization.slice("Bearer ".length), "utf8");
  return (
    expected.length === provided.length &&
    timingSafeEqual(expected, provided)
  );
}

function getProviderDiagnostics(response, body, bodyReadFailed = false) {
  if (bodyReadFailed) {
    return {
      errorCategory: "provider_error",
      providerCode: response.status,
      providerStatus: null,
      providerMessage: "Gemini returned an error.",
    };
  }

  const error =
    body && typeof body === "object" ? body.error : null;
  const rawStatus = error && typeof error.status === "string" ? error.status : "";
  const providerStatus = PROVIDER_STATUSES.has(rawStatus) ? rawStatus : null;
  const providerMessage =
    error && typeof error.message === "string" ? error.message.toLowerCase() : "";

  let errorCategory = "provider_error";
  let safeMessage = "Gemini returned an error.";

  if (
    response.status === 400 &&
    providerStatus === "FAILED_PRECONDITION" &&
    providerMessage === "user location is not supported for the api use"
  ) {
    errorCategory = "unsupported_location";
    safeMessage = "User location is not supported for the API use.";
  } else if (
    response.status === 401 ||
    response.status === 403 ||
    providerStatus === "UNAUTHENTICATED" ||
    providerStatus === "PERMISSION_DENIED"
  ) {
    errorCategory = "authentication_error";
    safeMessage = "Gemini API access was denied.";
  } else if (response.status === 429 || providerStatus === "RESOURCE_EXHAUSTED") {
    errorCategory = "rate_limited";
    safeMessage = "Gemini rate or quota limit was reached.";
  } else if (response.status === 400 || providerStatus === "INVALID_ARGUMENT") {
    safeMessage = "Gemini rejected the request.";
  }

  const rawCode = error && error.code;
  const providerCode =
    Number.isInteger(rawCode) && rawCode >= 400 && rawCode <= 599
      ? rawCode
      : response.status;

  return {
    errorCategory,
    providerCode,
    providerStatus,
    providerMessage: safeMessage,
  };
}

function getInvalidResponseDiagnostics() {
  return {
    errorCategory: "invalid_provider_response",
    providerCode: null,
    providerStatus: null,
    providerMessage: null,
  };
}

export default async function handler(request, response) {
  if (request.method !== "POST") {
    send(response, 405, false, "invalid_request");
    return;
  }

  const sharedSecret = process.env.GEMINI_CONNECTIVITY_TEST_SECRET;
  if (typeof sharedSecret !== "string" || sharedSecret.length < 32) {
    send(response, 503, false, "configuration_error");
    return;
  }

  if (!isAuthorized(request, sharedSecret)) {
    send(response, 401, false, "unauthorized");
    return;
  }

  const testMode = getTestMode(request);
  if (testMode === null) {
    send(response, 400, false, "invalid_request");
    return;
  }

  const requestBody = await hasRequestBody(request);
  if (requestBody === "timeout") {
    send(response, 408, false, "invalid_request");
    return;
  }
  if (requestBody === "error") {
    send(response, 400, false, "invalid_request");
    return;
  }
  if (requestBody) {
    send(response, 400, false, "invalid_request");
    return;
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (typeof apiKey !== "string" || apiKey.length === 0) {
    send(response, 503, false, "configuration_error");
    return;
  }
  if (testMode === "image" && !isValidSyntheticImage()) {
    send(response, 503, false, "configuration_error");
    return;
  }

  const parts = [
    { text: testMode === "image" ? IMAGE_TEST_PROMPT : PROMPT },
  ];
  if (testMode === "image") {
    parts.push({
      inlineData: {
        mimeType: "image/png",
        data: SYNTHETIC_REPORT_CARD_BASE64,
      },
    });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const geminiResponse = await fetch(GEMINI_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{ parts }],
      }),
      signal: controller.signal,
    });

    let providerBody;
    let bodyReadFailed = false;
    try {
      providerBody = await geminiResponse.json();
      if (controller.signal.aborted) {
        throw new Error("Gemini request timed out while reading its response.");
      }
    } catch {
      if (controller.signal.aborted) {
        throw new Error("Gemini request timed out while reading its response.");
      }
      bodyReadFailed = true;
    }

    if (geminiResponse.ok) {
      if (bodyReadFailed) {
        const diagnostics = getInvalidResponseDiagnostics();
        send(
          response,
          502,
          false,
          diagnostics.errorCategory,
          diagnostics.providerCode,
          diagnostics.providerStatus,
          diagnostics.providerMessage,
        );
        return;
      }
      send(response, geminiResponse.status, true, null, geminiResponse.status);
      return;
    }

    const diagnostics = getProviderDiagnostics(
      geminiResponse,
      providerBody,
      bodyReadFailed,
    );
    send(
      response,
      geminiResponse.status,
      false,
      diagnostics.errorCategory,
      diagnostics.providerCode,
      diagnostics.providerStatus,
      diagnostics.providerMessage,
    );
  } catch {
    const timedOut = controller.signal.aborted;
    send(
      response,
      timedOut ? 504 : 502,
      false,
      timedOut ? "timeout" : "network_error",
    );
  } finally {
    clearTimeout(timeout);
  }
}
