import { timingSafeEqual } from "node:crypto";

const GEMINI_URL =
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent";
const PROMPT = "Reply with OK";
const REQUEST_TIMEOUT_MS = 15_000;
const REQUEST_BODY_TIMEOUT_MS = 5_000;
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
        contents: [{ parts: [{ text: PROMPT }] }],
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
