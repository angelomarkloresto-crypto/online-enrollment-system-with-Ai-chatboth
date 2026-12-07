import { timingSafeEqual } from "node:crypto";

const GEMINI_URL =
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent";
const PROMPT = "Reply with OK";
const REQUEST_TIMEOUT_MS = 15_000;

function send(response, status, success, errorCategory) {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.end(
    JSON.stringify({
      success,
      http_status: status,
      error_category: errorCategory,
    }),
  );
}

function hasRequestBody(request) {
  const contentLength = request.headers["content-length"];
  if (contentLength !== undefined && Number(contentLength) !== 0) {
    return true;
  }
  if (request.headers["transfer-encoding"] !== undefined) {
    return true;
  }

  try {
    return request.body !== undefined && request.body !== null;
  } catch {
    return true;
  }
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

async function getProviderError(response) {
  try {
    const body = await response.json();
    return body && typeof body === "object" ? body.error : null;
  } catch {
    return null;
  }
}

async function getErrorCategory(response) {
  const error = await getProviderError(response);
  const providerStatus = error && typeof error.status === "string" ? error.status : "";
  const providerMessage =
    error && typeof error.message === "string" ? error.message.toLowerCase() : "";

  if (
    response.status === 400 &&
    providerStatus === "FAILED_PRECONDITION" &&
    providerMessage === "user location is not supported for the api use"
  ) {
    return "unsupported_location";
  }
  if (response.status === 401 || response.status === 403) {
    return "authentication_error";
  }
  if (response.status === 429) {
    return "rate_limited";
  }
  return "provider_error";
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
  if (hasRequestBody(request)) {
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
  let geminiResponse;
  try {
    geminiResponse = await fetch(GEMINI_URL, {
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
  } catch {
    const timedOut = controller.signal.aborted;
    send(
      response,
      timedOut ? 504 : 502,
      false,
      timedOut ? "timeout" : "network_error",
    );
    return;
  } finally {
    clearTimeout(timeout);
  }

  if (geminiResponse.ok) {
    send(response, geminiResponse.status, true, null);
    return;
  }

  send(
    response,
    geminiResponse.status,
    false,
    await getErrorCategory(geminiResponse),
  );
}
